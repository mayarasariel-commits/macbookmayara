// Gera um arquivo de correção com nomes e valores protegidos, para o repositório público.
// Uso: node manutencao/cifrar.js <plano.json> <saida.json> [--pem chave_publica_de_teste.pem]
//
// O plano (que NÃO vai para o repositório) tem "descricao" e as operações, por exemplo
// { "descricao": "...", "criar": [{ "id": "...", "campos": { ... } }] }.
// A saída mantém só a "descricao" aberta; as operações vão em "cifrado", com AES-256-GCM e a chave
// protegida por cada chave pública atual da conta de serviço que grava os dados. Só a gravação
// automática (que tem a chave privada no segredo do GitHub) consegue abrir.
const fs = require("fs");
const crypto = require("crypto");

const CONTA = "publicar-site@financeiro-sobab-5b4f6.iam.gserviceaccount.com";

(async () => {
  const [, , entrada, saida, flag, pem] = process.argv;
  if (!entrada || !saida) throw new Error("uso: node manutencao/cifrar.js <plano.json> <saida.json>");
  const { descricao, ...ops } = JSON.parse(fs.readFileSync(entrada, "utf8"));
  let pubs;
  if (flag === "--pem") pubs = [crypto.createPublicKey(fs.readFileSync(pem))];
  else {
    const r = await fetch("https://www.googleapis.com/service_accounts/v1/metadata/x509/" + CONTA);
    if (!r.ok) throw new Error("não foi possível buscar as chaves públicas: HTTP " + r.status);
    pubs = Object.values(await r.json()).map(c => new crypto.X509Certificate(c).publicKey);
  }
  const chave = crypto.randomBytes(32), iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", chave, iv);
  const dados = Buffer.concat([c.update(JSON.stringify(ops)), c.final()]);
  const cifrado = {
    chaves: pubs.map(k => crypto.publicEncrypt({ key: k, oaepHash: "sha256" }, chave).toString("base64")),
    iv: iv.toString("base64"), tag: c.getAuthTag().toString("base64"), dados: dados.toString("base64")
  };
  fs.writeFileSync(saida, JSON.stringify({ descricao, cifrado }, null, 1) + "\n");
  console.log(`${saida}: ${Object.values(ops).flat().length} operações cifradas para ${pubs.length} chave(s)`);
})().catch(e => { console.error(e.message); process.exit(1); });
