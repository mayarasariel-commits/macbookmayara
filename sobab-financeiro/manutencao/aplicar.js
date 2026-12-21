// Aplica uma correção de dados no Firestore de produção a partir de um arquivo de operações.
// Uso: node manutencao/aplicar.js manutencao/<arquivo>.json
// Credencial: GOOGLE_APPLICATION_CREDENTIALS (conta de serviço). Com FIRESTORE_EMULATOR_HOST, usa o emulador.
//
// O arquivo fica num repositório público, então não leva valores nem nomes: cada lançamento é
// identificado pelo id e conferido por uma impressão digital (sha256 de "data|tipo|valor", 16 caracteres).
// Só é apagado ou alterado o lançamento cuja impressão digital confere; com "manter", só se o lançamento que fica ainda existir.
// O log mostra só ids e contagens.
//
// Lançamentos novos com nome e valor (op "criar") vão no campo "cifrado", gerado por manutencao/cifrar.js:
// criptografados com a chave pública da conta de serviço, só a gravação automática consegue abrir.
const fs = require("fs");
const crypto = require("crypto");
const { mesmoFavorecido } = require("../site/js/regras.js");

const PROJ = process.env.FIREBASE_PROJECT || "financeiro-sobab-5b4f6";
const EMU = process.env.FIRESTORE_EMULATOR_HOST;
const RAIZ = `projects/${PROJ}/databases/(default)/documents`;
const BASE = (EMU ? `http://${EMU}` : "https://firestore.googleapis.com") + "/v1/";

const digital = x => crypto.createHash("sha256").update(`${x.data}|${x.tipo}|${(+x.valor).toFixed(2)}`).digest("hex").slice(0, 16);
const b64 = s => Buffer.from(s).toString("base64url");

async function token() {
  if (EMU) return "owner";
  const sa = JSON.parse(fs.readFileSync(process.env.GOOGLE_APPLICATION_CREDENTIALS, "utf8"));
  const agora = Math.floor(Date.now() / 1000);
  const corpo = b64(JSON.stringify({ alg: "RS256", typ: "JWT" })) + "." + b64(JSON.stringify({
    iss: sa.client_email, scope: "https://www.googleapis.com/auth/datastore", aud: "https://oauth2.googleapis.com/token", iat: agora, exp: agora + 3600 }));
  const jwt = corpo + "." + crypto.createSign("RSA-SHA256").update(corpo).sign(sa.private_key).toString("base64url");
  const r = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: "grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=" + jwt });
  const j = await r.json();
  if (!j.access_token) throw new Error("Não foi possível entrar com a conta de serviço: " + (j.error || r.status));
  return j.access_token;
}

function valor(v) {
  const [t, x] = Object.entries(v)[0];
  if (t === "integerValue") return +x;
  if (t === "doubleValue") return x;
  if (t === "mapValue") return Object.fromEntries(Object.entries(x.fields || {}).map(([k, y]) => [k, valor(y)]));
  if (t === "arrayValue") return (x.values || []).map(valor);
  return x;
}
// Abre o campo "cifrado" com a chave privada da conta de serviço (no emulador, CHAVE_PRIVADA_TESTE)
function abrir(c) {
  const priv = EMU ? fs.readFileSync(process.env.CHAVE_PRIVADA_TESTE, "utf8")
    : JSON.parse(fs.readFileSync(process.env.GOOGLE_APPLICATION_CREDENTIALS, "utf8")).private_key;
  const B = s => Buffer.from(s, "base64");
  for (const k of c.chaves) {
    try {
      const chave = crypto.privateDecrypt({ key: priv, oaepHash: "sha256" }, B(k));
      const d = crypto.createDecipheriv("aes-256-gcm", chave, B(c.iv)); d.setAuthTag(B(c.tag));
      return JSON.parse(Buffer.concat([d.update(B(c.dados)), d.final()]).toString("utf8"));
    } catch (e) { /* outra chave da conta de serviço */ }
  }
  throw new Error("A chave da conta de serviço não abre este arquivo: gere de novo com manutencao/cifrar.js.");
}
const paraFs = v => typeof v === "number" ? { doubleValue: v } : typeof v === "boolean" ? { booleanValue: v } : { stringValue: String(v) };

(async () => {
  const ops = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
  if (ops.cifrado) Object.assign(ops, abrir(ops.cifrado));
  const tk = await token();
  const H = { Authorization: "Bearer " + tk, "Content-Type": "application/json" };
  const ler = async id => {
    const r = await fetch(`${BASE}${RAIZ}/lanc/${encodeURIComponent(id)}`, { headers: H });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`leitura de ${id}: HTTP ${r.status}`);
    const d = await r.json();
    return { ...Object.fromEntries(Object.entries(d.fields || {}).map(([k, v]) => [k, valor(v)])), _ut: d.updateTime };
  };
  const escritas = [], cont = { apagar: 0, ajustar: 0, ja: 0, difere: 0 };
  for (const op of ops.apagar || []) {
    const x = await ler(op.id);
    if (!x) { cont.ja++; console.log(op.id, "já não existe"); continue; }
    if (digital(x) !== op.h) { cont.difere++; console.log(op.id, "não confere, ficou como está"); continue; }
    // "manter": o lançamento que fica no lugar da cópia. Se ele já não existir, a cópia não é apagada.
    if (op.manter && !(await ler(op.manter))) { cont.difere++; console.log(op.id, "o lançamento que deveria ficar não existe mais, a cópia ficou"); continue; }
    escritas.push({ delete: `${RAIZ}/lanc/${op.id}`, currentDocument: { updateTime: x._ut } }); cont.apagar++;
    console.log(op.id, "será apagado");
  }
  for (const op of ops.ajustar || []) {
    const x = await ler(op.id);
    if (!x || digital(x) !== op.h) { cont.difere++; console.log(op.id, "não confere, ficou como está"); continue; }
    escritas.push({ update: { name: `${RAIZ}/lanc/${op.id}`, fields: Object.fromEntries(Object.entries(op.set).map(([k, v]) => [k, paraFs(v)])) },
      updateMask: { fieldPaths: Object.keys(op.set) }, currentDocument: { updateTime: x._ut } }); cont.ajustar++;
    console.log(op.id, "será ajustado");
  }
  // Restaura lançamentos apagados por engano: só cria se o id não existir (sem nomes de pessoas no arquivo)
  for (const op of ops.restaurar || []) {
    if (await ler(op.id)) { console.log(op.id, "já existe, não restaurado"); continue; }
    escritas.push({ update: { name: `${RAIZ}/lanc/${op.id}`, fields: Object.fromEntries(Object.entries(op.campos).map(([k, v]) => [k, paraFs(v)])) },
      currentDocument: { exists: false } }); cont.restaurar = (cont.restaurar || 0) + 1;
    console.log(op.id, "será restaurado");
  }
  // Lançamento novo (pagamento feito e ainda não conferido no extrato). Se o mesmo pagamento já entrou
  // pelo extrato (mesma conta, mesmo valor, até 3 dias, mesmo favorecido), não duplica: só completa categoria e favorecido.
  let todos = null; const pares = new Set();
  for (const op of ops.criar || []) {
    const x = op.campos;
    if (await ler(op.id)) { cont.lanc = (cont.lanc || 0) + 1; console.log(op.id, "já existe, não criado"); continue; }
    if (!todos) {
      todos = []; let pg = "";
      do {
        const r = await (await fetch(`${BASE}${RAIZ}/lanc?pageSize=300${pg ? "&pageToken=" + pg : ""}`, { headers: H })).json();
        for (const d of r.documents || []) todos.push({ id: d.name.split("/").pop(), ...Object.fromEntries(Object.entries(d.fields || {}).map(([k, v]) => [k, valor(v)])), _ut: d.updateTime });
        pg = r.nextPageToken;
      } while (pg);
    }
    const perto = todos.filter(y => !pares.has(y.id) && y.status === "realizado" && y.tipo === x.tipo && (y.conta || "cora") === (x.conta || "cora") &&
      Math.abs(+y.valor - x.valor) < 0.005 && Math.abs(new Date(y.data) - new Date(x.data)) <= 3 * 864e5);
    const par = perto.find(y => y.pessoa && mesmoFavorecido(y.pessoa, x.pessoa));
    if (par) {
      pares.add(par.id);
      const set = {}; if (par.cat !== x.cat) set.cat = x.cat; if (!par.obs && x.obs) set.obs = x.obs;
      if (Object.keys(set).length) escritas.push({ update: { name: `${RAIZ}/lanc/${par.id}`, fields: Object.fromEntries(Object.entries(set).map(([k, v]) => [k, paraFs(v)])) },
        updateMask: { fieldPaths: Object.keys(set) }, currentDocument: { updateTime: par._ut } });
      cont.lanc = (cont.lanc || 0) + 1; console.log(op.id, `já estava lançado (${par.id})${Object.keys(set).length ? ", categoria completada" : ""}`); continue;
    }
    if (perto.length) console.log(op.id, `atenção: há outro pagamento do mesmo valor perto dessa data (${perto.map(y => y.id).join(", ")})`);
    escritas.push({ update: { name: `${RAIZ}/lanc/${op.id}`, fields: Object.fromEntries(Object.entries(x).map(([k, v]) => [k, paraFs(v)])) },
      currentDocument: { exists: false } }); cont.criar = (cont.criar || 0) + 1;
    console.log(op.id, "será criado");
  }
  if (escritas.length) {
    const r = await fetch(`${BASE}${RAIZ}:commit`, { method: "POST", headers: H, body: JSON.stringify({ writes: escritas }) });
    if (!r.ok) throw new Error("gravação recusada: HTTP " + r.status + " " + (await r.text()).slice(0, 300));
  }
  console.log(`Apagados: ${cont.apagar} · ajustados: ${cont.ajustar} · restaurados: ${cont.restaurar || 0} · criados: ${cont.criar || 0} · já lançados antes: ${cont.lanc || 0} · já não existiam: ${cont.ja} · não conferiram: ${cont.difere}`);

  // Exportação para diagnóstico: os lançamentos do período saem criptografados (AES-256-GCM, chave
  // protegida com a chave pública de manutencao/chave_publica.pem). Só quem tem a chave privada lê.
  if (ops.exportar) {
    const docs = [];
    let pg = "";
    do {
      const r = await (await fetch(`${BASE}${RAIZ}/lanc?pageSize=300${pg ? "&pageToken=" + pg : ""}`, { headers: H })).json();
      for (const d of r.documents || []) {
        const x = Object.fromEntries(Object.entries(d.fields || {}).map(([k, v]) => [k, valor(v)]));
        if (x.data >= ops.exportar.de && x.data <= ops.exportar.ate) docs.push({ id: d.name.split("/").pop(), ...x, _ut: d.updateTime });
      }
      pg = r.nextPageToken;
    } while (pg);
    if (ops.exportar.cad) {
      const c = await (await fetch(`${BASE}${RAIZ}/cad/geral`, { headers: H })).json();
      docs.push({ id: "__cad_geral", ...valor({ mapValue: { fields: c.fields || {} } }) });
    }
    const chave = crypto.randomBytes(32), iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv("aes-256-gcm", chave, iv);
    const cifra = Buffer.concat([c.update(require("zlib").gzipSync(JSON.stringify(docs))), c.final()]);
    const pub = fs.readFileSync(require("path").join(__dirname, "chave_publica.pem"));
    const ck = crypto.publicEncrypt({ key: pub, oaepHash: "sha256" }, chave);
    const pacote = [ck, iv, c.getAuthTag(), cifra].map(b => b.toString("base64")).join(".");
    console.log(`Exportados ${docs.length} lançamentos (criptografados):`);
    for (let i = 0; i < pacote.length; i += 2000) console.log("CRIPT " + String(i / 2000).padStart(4, "0") + " " + pacote.slice(i, i + 2000));
  }

  // Conferência: saldo da conta no sistema contra o extrato, sem mostrar o valor
  if (ops.saldoEsperado) {
    const cad = await (await fetch(`${BASE}${RAIZ}/cad/geral`, { headers: H })).json();
    const contas = valor({ mapValue: { fields: cad.fields || {} } }).contas || [];
    const c = contas.find(k => k.id === ops.conta) || { saldoInicial: 0, desde: "0000-00-00" };
    let saldo = +c.saldoInicial || 0, pagina = "";
    do {
      const r = await (await fetch(`${BASE}${RAIZ}/lanc?pageSize=300${pagina ? "&pageToken=" + pagina : ""}`, { headers: H })).json();
      for (const d of r.documents || []) {
        const x = Object.fromEntries(Object.entries(d.fields || {}).map(([k, v]) => [k, valor(v)]));
        if (x.status === "realizado" && (x.conta || "cora") === ops.conta && x.data >= c.desde && x.data <= ops.ate) saldo += x.tipo === "E" ? +x.valor : -x.valor;
      }
      pagina = r.nextPageToken;
    } while (pagina);
    const ok = crypto.createHash("sha256").update(saldo.toFixed(2)).digest("hex").slice(0, 16) === ops.saldoEsperado;
    console.log(`Saldo da conta em ${ops.ate} confere com o extrato: ${ok ? "sim" : "não"}`);
    if (!ok) process.exitCode = 2;
  }
})().catch(e => { console.error(e.message); process.exit(1); });
