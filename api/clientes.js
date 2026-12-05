// API do CRM Opulenza
// GET    /api/clientes          -> lista os clientes
// POST   /api/clientes          -> cadastra { nome, telefone, item, data }
// PATCH  /api/clientes?id=...   -> registra a venda { status: "vendido", produto, valor, dataVenda } ou desfaz { status: "aberto" }
// DELETE /api/clientes?id=...   -> exclui um cliente
//
// Os dados ficam no Upstash Redis (Marketplace da Vercel). A integração cria as
// variáveis de conexão automaticamente; os nomes variam (KV_REST_API_URL,
// UPSTASH_REDIS_REST_URL, com ou sem prefixo, ou só REDIS_URL), então a API
// procura todas essas formas.
// O acesso é protegido pela variável CRM_SENHA (senha da equipe).

const KEY = "opulenza:clientes";

function descobrirBanco() {
  const env = process.env;
  const chaves = Object.keys(env);
  // 1) URL + token REST (Upstash / antigo Vercel KV), com ou sem prefixo
  const urlKey = chaves.find((k) => /(^|_)KV_REST_API_URL$/.test(k) && env[k])
    || chaves.find((k) => /UPSTASH_REDIS_REST_URL$/.test(k) && env[k]);
  if (urlKey) {
    const tokenKey = urlKey.replace(/URL$/, "TOKEN");
    if (env[tokenKey]) return { modo: "upstash", url: env[urlKey], token: env[tokenKey] };
  }
  // 2) Só a URL redis:// do Upstash: dá para montar o acesso REST a partir dela
  const redisKey = chaves.find((k) => /(^|_)(REDIS_URL|KV_URL)$/.test(k) && env[k]);
  if (redisKey) {
    try {
      const u = new URL(env[redisKey]);
      if (u.hostname.endsWith("upstash.io") && u.password) {
        return { modo: "upstash", url: `https://${u.hostname}`, token: decodeURIComponent(u.password) };
      }
      return { modo: "incompativel", encontrados: [redisKey], host: u.hostname };
    } catch { /* URL inválida */ }
  }
  // 3) No computador (npm run dev): memória, só para testes
  if (!env.VERCEL) return { modo: "memoria" };
  // 4) Na Vercel sem banco: não finge que salvou
  return { modo: "sem-banco", encontrados: chaves.filter((k) => /REDIS|KV|UPSTASH/i.test(k)) };
}

const BANCO = descobrirBanco();
const memoria = globalThis.__crmMemoria || (globalThis.__crmMemoria = new Map());

async function redis(comando) {
  if (BANCO.modo === "memoria") {
    const [cmd, , campo, valor] = comando;
    if (cmd === "HGETALL") return [...memoria.entries()].flat();
    if (cmd === "HGET") return memoria.get(campo) ?? null;
    if (cmd === "HSET") { memoria.set(campo, valor); return 1; }
    if (cmd === "HDEL") return memoria.delete(campo) ? 1 : 0;
    throw new Error("comando não suportado");
  }
  const r = await fetch(BANCO.url, {
    method: "POST",
    headers: { Authorization: `Bearer ${BANCO.token}`, "Content-Type": "application/json" },
    body: JSON.stringify(comando),
  });
  const json = await r.json().catch(() => ({}));
  if (!r.ok || json.error) throw new Error(json.error || `Redis respondeu ${r.status}`);
  return json.result;
}

function lerCorpo(req) {
  if (req.body && typeof req.body === "object") return Promise.resolve(req.body);
  return new Promise((resolve, reject) => {
    let dados = "";
    req.on("data", (p) => { dados += p; if (dados.length > 1e5) req.destroy(); });
    req.on("end", () => { try { resolve(dados ? JSON.parse(dados) : {}); } catch (e) { reject(e); } });
    req.on("error", reject);
  });
}

function responder(res, status, corpo) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(corpo));
}

function validar(c) {
  const erros = {};
  const nome = String(c.nome || "").trim();
  const telefone = String(c.telefone || "").replace(/\D/g, "");
  const item = String(c.item || "").trim();
  const data = String(c.data || "").trim();
  if (nome.length < 2) erros.nome = "Informe o nome do cliente.";
  if (telefone.length < 10 || telefone.length > 13) erros.telefone = "Informe o telefone com DDD.";
  if (!item) erros.item = "Informe o item de interesse.";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(data) || isNaN(Date.parse(data))) erros.data = "Informe a data de entrada.";
  return { erros, cliente: { nome: nome.slice(0, 120), telefone, item: item.slice(0, 160), data } };
}

export default async function handler(req, res) {
  const senha = process.env.CRM_SENHA;
  if (!senha) return responder(res, 500, { erro: "Configure a variável CRM_SENHA na Vercel." });
  if (req.headers["x-crm-senha"] !== senha) return responder(res, 401, { erro: "Senha incorreta." });

  if (BANCO.modo === "sem-banco" || BANCO.modo === "incompativel") {
    return responder(res, 503, {
      erro: BANCO.modo === "sem-banco"
        ? "O banco de dados não está conectado. Na Vercel, abra Storage, conecte o banco Upstash a este projeto e faça Redeploy."
        : "O banco conectado não é do tipo Upstash. Na Vercel, abra Storage, crie um banco Upstash (Redis) e conecte a este projeto.",
      variaveisEncontradas: BANCO.encontrados,
    });
  }

  try {
    if (req.method === "GET") {
      const plano = (await redis(["HGETALL", KEY])) || [];
      const lista = [];
      for (let i = 0; i < plano.length; i += 2) {
        try { lista.push(JSON.parse(plano[i + 1])); } catch { /* ignora registro inválido */ }
      }
      lista.sort((a, b) => (b.data + b.criadoEm).localeCompare(a.data + a.criadoEm));
      return responder(res, 200, { clientes: lista, banco: BANCO.modo });
    }

    if (req.method === "POST") {
      const corpo = await lerCorpo(req);
      const { erros, cliente } = validar(corpo);
      if (Object.keys(erros).length) return responder(res, 400, { erro: "Preencha os campos obrigatórios.", erros });
      const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
      const registro = { id, ...cliente, status: "aberto", criadoEm: new Date().toISOString() };
      await redis(["HSET", KEY, id, JSON.stringify(registro)]);
      return responder(res, 201, { cliente: registro });
    }

    if (req.method === "PATCH") {
      // registrar venda: { status: "vendido", valor, dataVenda }  |  desfazer: { status: "aberto" }
      const id = new URL(req.url, "http://x").searchParams.get("id");
      if (!id) return responder(res, 400, { erro: "Informe o id." });
      const atual = await redis(["HGET", KEY, id]);
      if (!atual) return responder(res, 404, { erro: "Cliente não encontrado." });
      const cliente = JSON.parse(atual);
      const corpo = await lerCorpo(req);
      if (corpo.status === "vendido") {
        const valor = typeof corpo.valor === "number" ? corpo.valor : Number(String(corpo.valor ?? "").replace(/\./g, "").replace(",", "."));
        const dataVenda = String(corpo.dataVenda || "").trim();
        const produto = String(corpo.produto || cliente.item || "").trim().slice(0, 160);
        const erros = {};
        if (!produto) erros.produto = "Informe o que foi vendido.";
        if (!isFinite(valor) || valor <= 0) erros.valor = "Informe o valor da venda.";
        if (!/^\d{4}-\d{2}-\d{2}$/.test(dataVenda) || isNaN(Date.parse(dataVenda))) erros.dataVenda = "Informe a data da venda.";
        if (Object.keys(erros).length) return responder(res, 400, { erro: "Preencha os campos obrigatórios.", erros });
        Object.assign(cliente, { status: "vendido", produto, valor: Math.round(valor * 100) / 100, dataVenda });
      } else if (corpo.status === "aberto") {
        cliente.status = "aberto"; delete cliente.valor; delete cliente.dataVenda; delete cliente.produto;
      } else {
        return responder(res, 400, { erro: "Status inválido." });
      }
      await redis(["HSET", KEY, id, JSON.stringify(cliente)]);
      return responder(res, 200, { cliente });
    }

    if (req.method === "DELETE") {
      const id = new URL(req.url, "http://x").searchParams.get("id");
      if (!id) return responder(res, 400, { erro: "Informe o id." });
      await redis(["HDEL", KEY, id]);
      return responder(res, 200, { ok: true });
    }

    res.setHeader("Allow", "GET, POST, PATCH, DELETE");
    return responder(res, 405, { erro: "Método não permitido." });
  } catch (e) {
    return responder(res, 500, { erro: "Erro ao acessar o banco de dados.", detalhe: String(e.message || e) });
  }
}
