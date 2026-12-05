// API do CRM Opulenza
// GET    /api/clientes          -> lista os clientes
// POST   /api/clientes          -> cadastra { nome, telefone, item, data }
// PATCH  /api/clientes?id=...   -> registra a venda { status: "vendido", valor, dataVenda } ou desfaz { status: "aberto" }
// DELETE /api/clientes?id=...   -> exclui um cliente
//
// Os dados ficam no Upstash Redis (Marketplace da Vercel). A integração cria
// as variáveis KV_REST_API_URL e KV_REST_API_TOKEN automaticamente.
// O acesso é protegido pela variável CRM_SENHA (senha da equipe).

const KEY = "opulenza:clientes";

const REDIS_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const REDIS_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;

// Sem banco configurado (apenas para testes no computador): guarda na memória.
const memoria = globalThis.__crmMemoria || (globalThis.__crmMemoria = new Map());

async function redis(comando) {
  if (!REDIS_URL || !REDIS_TOKEN) {
    const [cmd, , campo, valor] = comando;
    if (cmd === "HGETALL") return [...memoria.entries()].flat();
    if (cmd === "HGET") return memoria.get(campo) ?? null;
    if (cmd === "HSET") { memoria.set(campo, valor); return 1; }
    if (cmd === "HDEL") return memoria.delete(campo) ? 1 : 0;
    throw new Error("comando não suportado");
  }
  const r = await fetch(REDIS_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${REDIS_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify(comando),
  });
  const json = await r.json();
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

  try {
    if (req.method === "GET") {
      const plano = (await redis(["HGETALL", KEY])) || [];
      const lista = [];
      for (let i = 0; i < plano.length; i += 2) {
        try { lista.push(JSON.parse(plano[i + 1])); } catch { /* ignora registro inválido */ }
      }
      lista.sort((a, b) => (b.data + b.criadoEm).localeCompare(a.data + a.criadoEm));
      return responder(res, 200, { clientes: lista });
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
        const erros = {};
        if (!isFinite(valor) || valor <= 0) erros.valor = "Informe o valor da venda.";
        if (!/^\d{4}-\d{2}-\d{2}$/.test(dataVenda) || isNaN(Date.parse(dataVenda))) erros.dataVenda = "Informe a data da venda.";
        if (Object.keys(erros).length) return responder(res, 400, { erro: "Preencha os campos obrigatórios.", erros });
        Object.assign(cliente, { status: "vendido", valor: Math.round(valor * 100) / 100, dataVenda });
      } else if (corpo.status === "aberto") {
        cliente.status = "aberto"; delete cliente.valor; delete cliente.dataVenda;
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
