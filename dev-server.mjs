// Servidor só para testar no computador: `npm run dev` e abra http://localhost:3000
// Usa a mesma API da Vercel, com os dados guardados na memória (somem ao fechar).
// Senha de teste: "teste" (ou defina CRM_SENHA antes de rodar).
import http from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";

process.env.CRM_SENHA ||= "teste";
const { default: handler } = await import("./api/clientes.js");
const raiz = fileURLToPath(new URL(".", import.meta.url));
const tipos = { ".html": "text/html; charset=utf-8", ".png": "image/png", ".js": "text/javascript", ".css": "text/css" };

http.createServer(async (req, res) => {
  if (req.url.startsWith("/api/clientes")) return handler(req, res);
  const caminho = req.url === "/" ? "/index.html" : decodeURIComponent(req.url.split("?")[0]);
  if (caminho.includes("..") || caminho.startsWith("/api")) { res.statusCode = 404; return res.end(); }
  try {
    const dados = await readFile(join(raiz, caminho));
    res.setHeader("Content-Type", tipos[extname(caminho)] || "application/octet-stream");
    res.end(dados);
  } catch { res.statusCode = 404; res.end("Não encontrado"); }
}).listen(process.env.PORT || 3000, () => console.log(`CRM em http://localhost:${process.env.PORT || 3000} (senha: ${process.env.CRM_SENHA})`));
