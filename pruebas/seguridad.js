// ═══════════════════════════════════════════════════════════════════════════════
// PRUEBAS DE SEGURIDAD — `npm run seguridad`
// Levanta el server.js real con Firestore, Firebase Auth y Mercado Pago
// SIMULADOS en memoria, y lo ataca por HTTP. No toca producción ni usa claves.
// ═══════════════════════════════════════════════════════════════════════════════
const Module = require("module");
const crypto = require("crypto");
const path   = require("path");
const http   = require("http");

// ─── Entorno fijo: nunca el .env real ─────────────────────────────────────────
process.env.NODE_ENV = "production";
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = Buffer.from("{}").toString("base64");
process.env.PUBLIC_URL = "http://localhost";
process.env.MP_CLIENT_ID = "cliente";
process.env.MP_CLIENT_SECRET = "SECRETO-CLIENTE";
process.env.ADMIN_EMAIL = "admin@prueba.test";
process.env.ADMIN_SEED_PASSWORD = "";
process.env.MP_WEBHOOK_SECRET = "secreto-webhook";
process.env.MP_WEBHOOK_FIRMA_OBLIGATORIA = "";
process.env.AUTH_HANDLER_PROPIO = "";

// ─── Firestore simulado ───────────────────────────────────────────────────────
const datos = new Map();              // "coleccion/id" → { v, data }
let escrituras = 0, fallarBorrado = false, trasLeer = null;
// Deja meter un ataque justo entre la lectura y la escritura de otro pedido.
const colarse = async k => { const f = trasLeer; if (f && k.startsWith("rooms/")) { trasLeer = null; await f(); } };
const copia = x => x === undefined ? undefined : structuredClone(x);
const pausa = (ms = 1) => new Promise(r => setTimeout(r, ms));
const fila  = k => datos.get(k);
const poner = (k, data) => { escrituras++; datos.set(k, { v: (fila(k)?.v || 0) + 1, data: copia(data) }); };
const foto  = (ref, f) => ({ ref, id: ref.id, exists: !!f, data: () => copia(f?.data) });
function docRef(col, id) {
  const k = `${col}/${id}`;
  const ref = {
    id, k,
    get: async () => { await pausa(); const s = foto(ref, fila(k)); await colarse(k); return s; },
    set: async d => { await pausa(); poner(k, d); },
    create: async d => { await pausa(); if (fila(k)) throw new Error("ya existe"); poner(k, d); },
    update: async d => { await pausa(); if (!fila(k)) throw new Error("no existe"); poner(k, { ...fila(k).data, ...d }); },
    delete: async () => { await pausa(); if (fallarBorrado) throw new Error("Firestore caído"); datos.delete(k); },
  };
  return ref;
}
const listar = (col, filtro = () => true) => {
  const docs = [...datos].filter(([k, f]) => k.startsWith(col + "/") && filtro(f.data))
    .map(([k, f]) => foto(docRef(col, k.slice(col.length + 1)), f));
  return { docs, size: docs.length, forEach: f => docs.forEach(f) };
};
const dbFalsa = {
  collection: col => ({
    doc: id => docRef(col, id),
    add: async d => poner(`${col}/${crypto.randomUUID()}`, d),
    get: async () => listar(col),
    where: (campo, _op, valor) => ({ get: async () => listar(col, d => d[campo] === valor) }),
  }),
  batch: () => ({ update() {}, commit: async () => {} }),
  // Concurrencia optimista, como Firestore: si algo leído cambió, se reintenta.
  async runTransaction(fn) {
    for (let i = 0; i < 500; i++) {
      const leidos = new Map(), ops = [];
      const r = await fn({
        get: async ref => { const f = fila(ref.k); leidos.set(ref.k, f?.v); await pausa(); await colarse(ref.k); return foto(ref, f); },
        set:    (ref, d) => ops.push(() => poner(ref.k, d)),
        update: (ref, d) => ops.push(() => poner(ref.k, { ...fila(ref.k).data, ...d })),
        delete: ref => ops.push(() => datos.delete(ref.k)),
      });
      if ([...leidos].every(([k, v]) => fila(k)?.v === v)) { ops.forEach(o => o()); return r; }
      await pausa(Math.random() * 5);
    }
    throw new Error("contención");
  },
};

// ─── Firebase Auth y Mercado Pago simulados ───────────────────────────────────
const usuarios = {
  "tok-ana":   { uid: "ana",   email: "ana@prueba.test",   email_verified: true },
  "tok-beto":  { uid: "beto",  email: "beto@prueba.test",  email_verified: true },
  "tok-mallo": { uid: "mallo", email: "mallo@prueba.test", email_verified: true, role: "admin", admin: true },
  "tok-falso-admin": { uid: "fa", email: "admin@prueba.test", email_verified: false },
  "tok-admin": { uid: "adm", email: "admin@prueba.test", email_verified: true },
};
const pagos = new Map();              // id → { token, ...datos del pago }
let ultimaPreferencia = null, alRenovar = async () => {};
const simulados = {
  "dotenv": { config() {} },
  "firebase-admin/app": { initializeApp() {}, cert: x => x },
  "firebase-admin/auth": { getAuth: () => ({
    verifyIdToken: async t => { if (!usuarios[t]) throw new Error("inválido"); return { ...usuarios[t] }; },
    listUsers: async () => ({ users: [] }),
  }) },
  "firebase-admin/firestore": { getFirestore: () => dbFalsa, FieldValue: { delete: () => null } },
  "mercadopago": {
    MercadoPagoConfig: class { constructor(c) { this.t = c.accessToken; } },
    Preference: class { async create({ body }) { ultimaPreferencia = body; return { init_point: "https://mp.test/pagar" }; } },
    Payment: class {
      constructor(c) { this.t = c.t; }
      async get({ id }) { const p = pagos.get(String(id)); if (!p || p.token !== this.t) throw new Error("404"); return copia(p); }
    },
  },
  "node-fetch": async (url, o) => {
    if (String(url).endsWith("/oauth/token")) {
      if (o.body.get("grant_type") === "refresh_token") await alRenovar();
      return { status: 200, json: async () => ({ access_token: "MP-NUEVO", refresh_token: "R2", user_id: 999, expires_in: 15552000 }) };
    }
    return { status: 200, json: async () => ({ nickname: "CUENTA" }) };
  },
};
const cargar = Module._load;
Module._load = function (pedido, ...r) { return simulados[pedido] || cargar.call(this, pedido, ...r); };
const silencio = () => {}; const log = console.log;
console.log = console.warn = console.error = silencio;
const app = require(path.join(__dirname, "..", "server.js"));

// ─── Utilidades ───────────────────────────────────────────────────────────────
let puerto, ipN = 0, fallas = 0, total = 0;
const conexiones = new http.Agent({ keepAlive: true, maxSockets: 100 });
const ipNueva = () => `10.${(ipN >> 16) & 255}.${(ipN >> 8) & 255}.${ipN++ & 255}`;
function pedir(metodo, ruta, { token, cuerpo, ip, cabeceras = {} } = {}) {
  return new Promise((ok, mal) => {
    const crudo = cuerpo === undefined ? null : typeof cuerpo === "string" ? cuerpo : JSON.stringify(cuerpo);
    const req = http.request({ host: "127.0.0.1", agent: conexiones, port: puerto, method: metodo, path: ruta, headers: {
      "cf-connecting-ip": ip || ipNueva(), ...(crudo !== null && { "content-type": "application/json" }),
      ...(token && { authorization: `Bearer ${token}` }), ...cabeceras } }, res => {
      let t = ""; res.on("data", d => t += d).on("end", () => {
        let json = null; try { json = JSON.parse(t); } catch {}
        ok({ status: res.statusCode, texto: t, json, cabeceras: res.headers });
      });
    });
    req.on("error", mal); if (crudo !== null) req.write(crudo); req.end();
  });
}
const prueba = (nombre, bien, detalle = "") => {
  total++; if (!bien) fallas++;
  log(`  ${bien ? "✅ resiste " : "❌ VULNERA"}  ${nombre}${!bien && detalle !== "" ? `  → ${detalle}` : ""}`);
};
const titulo = t => log(`\n${t}`);
const cuentaAuditoria = ev => listar("auditLog", d => d.evento === ev).size;
const conectarMp = (uid, token, userId, extra = {}) => poner(`mpTokens/${uid}`,
  { accessToken: token, refreshToken: "R1", userId, nickname: uid.toUpperCase(), expiresAt: Date.now() + 170 * 864e5, connectedAt: new Date().toISOString(), ...extra });
async function crearSala(token, n = 3, totalSala = 3000) {
  const r = await pedir("POST", "/api/rooms", { token, cuerpo: { title: "Asado", total: totalSala, participants: Array.from({ length: n }, (_, i) => `P${i + 1}`) } });
  return r.json;
}
const aviso = (sala, pago, o = {}) => pedir("POST", `/api/webhook?roomId=${sala}&type=payment&data.id=${pago}`, o);
const pagado = (sala, p) => fila(`rooms/${sala}`).data.participants.find(x => x.id === p).paid;
const pagoMp = (id, sala, p, extra = {}) => pagos.set(id, { token: "MP-ANA", status: "approved", external_reference: `${sala}:${p}`, transaction_amount: 1000, currency_id: "ARS", collector_id: 111, ...extra });

async function main() {
  const srv = app.listen(0, "127.0.0.1"); await new Promise(r => srv.once("listening", r)); puerto = srv.address().port;
  srv.keepAliveTimeout = 0; // que no cierre conexiones que el banco va a reutilizar
  conectarMp("ana", "MP-ANA", "111"); conectarMp("mallo", "MP-MALLO", "666");
  const sala = await crearSala("tok-ana");

  titulo("1. Cambiar el ID de la URL para ver o tocar lo de otro");
  let r = await pedir("GET", `/api/rooms/${sala.id}`);
  prueba("el link público no muestra uid, token ni IDs de pago", !/adminUid|mpAccessToken|paymentId/.test(r.texto), r.texto);
  prueba("otro usuario no ve mis salas en su lista", (await pedir("GET", "/api/rooms", { token: "tok-mallo" })).json.length === 0);
  prueba("otro usuario no puede borrar mi sala", (await pedir("DELETE", `/api/rooms/${sala.id}`, { token: "tok-mallo" })).status === 403);
  prueba("otro usuario no puede marcar pagos en mi sala", (await pedir("POST", `/api/rooms/${sala.id}/mark-paid/1`, { token: "tok-mallo" })).status === 403);
  r = await pedir("PATCH", `/api/rooms/${sala.id}/alias`, { token: "tok-mallo", cuerpo: { alias: "X" } });
  prueba("otro usuario no puede cambiar mi alias", [403, 404].includes(r.status), r.status);

  titulo("2 y 3. Hacerse admin");
  prueba("token con role:admin no abre el panel", (await pedir("GET", "/api/admin/users", { token: "tok-mallo" })).status === 403);
  prueba("registrarse con el email del admin sin verificar no abre el panel", (await pedir("GET", "/api/admin/users", { token: "tok-falso-admin" })).status === 403);
  prueba("sin sesión no abre el panel", (await pedir("GET", "/api/admin/users")).status === 401);
  prueba("el admin real sí entra", (await pedir("GET", "/api/admin/users", { token: "tok-admin" })).status === 200);
  r = await pedir("POST", "/api/rooms", { token: "tok-ana", cuerpo: { title: "T", total: 100, participants: ["a", "b"], role: "admin", adminUid: "beto", id: "ROBADA", mpAccessToken: "X" } });
  prueba("campos de más (role, adminUid, id) se ignoran", r.json.adminUid === "ana" && r.json.id !== "ROBADA" && !("role" in r.json));

  titulo("4. Secretos hacia el navegador");
  r = await pedir("GET", "/api/config");
  prueba("/api/config solo entrega la config pública de Firebase", Object.keys(r.json).sort().join() === "apiKey,authDomain,projectId");
  r = await pedir("POST", "/api/rooms", { token: "tok-ana", cuerpo: "{roto" });
  prueba("un JSON roto no revela rutas internas", r.status === 400 && !/node_modules|server\.js/.test(r.texto));

  titulo("6. Pagar el precio que yo quiera");
  await pedir("POST", `/api/rooms/${sala.id}/pay/1`, { cuerpo: { amount: 1, total: 1, unit_price: 1 } });
  prueba("el monto lo pone el servidor", ultimaPreferencia.items[0].unit_price === 1000, ultimaPreferencia.items[0].unit_price);
  pagoMp("501", sala.id, "1", { transaction_amount: 1 }); await aviso(sala.id, "501");
  prueba("un pago de $1 no salda la cuota", !pagado(sala.id, "1"));
  for (const t of [-5, 0, 1.5, "abc", 1e12]) {
    const x = await pedir("POST", "/api/rooms", { token: "tok-ana", cuerpo: { title: "T", total: t, participants: ["a", "b"] } });
    prueba(`sala con total ${t} rechazada`, x.status === 400, x.status);
  }

  titulo("7. Webhook falsificado");
  await aviso(sala.id, "999999");
  prueba("pago inventado no marca nada", !pagado(sala.id, "1"));
  pagoMp("502", sala.id, "1", { token: "MP-MALLO", collector_id: 666 });
  const salaM = await crearSala("tok-mallo"); await aviso(salaM.id, "502"); await aviso(sala.id, "502");
  prueba("pagarse a uno mismo no marca la sala ajena", !pagado(sala.id, "1"));
  pagoMp("503", sala.id, "1", { collector_id: 666 }); await aviso(sala.id, "503");
  prueba("cobro acreditado en otra cuenta rechazado", !pagado(sala.id, "1"));
  pagoMp("504", sala.id, "1", { status: "pending" }); await aviso(sala.id, "504");
  prueba("pago pendiente no cuenta", !pagado(sala.id, "1"));
  process.env.MP_WEBHOOK_FIRMA_OBLIGATORIA = "true";
  pagoMp("505", sala.id, "1");
  prueba("con firma obligatoria, aviso sin firma → 401", (await aviso(sala.id, "505")).status === 401);
  const ts = "1700000000", v1 = crypto.createHmac("sha256", "secreto-webhook").update(`id:505;request-id:rq;ts:${ts};`).digest("hex");
  r = await aviso(sala.id, "505", { cabeceras: { "x-signature": `ts=${ts},v1=${v1}`, "x-request-id": "rq" } });
  prueba("con firma correcta se acredita", r.status === 200 && pagado(sala.id, "1"));
  process.env.MP_WEBHOOK_FIRMA_OBLIGATORIA = "";
  pagos.get("505").status = "charged_back"; await aviso(sala.id, "505");
  prueba("pagar y después desconocer el pago (contracargo) deja de figurar como pagado", !pagado(sala.id, "1"));
  pagoMp("506", sala.id, "1"); await aviso(sala.id, "506");
  await aviso(sala.id, "505");
  prueba("el contracargo de un pago viejo no borra uno nuevo válido", pagado(sala.id, "1"));

  titulo("8. Cien pedidos en paralelo (equivalente al cupón)");
  const s2 = await crearSala("tok-ana", 20, 20000);
  for (let i = 1; i <= 20; i++) pagoMp(String(6000 + i), s2.id, String(i));
  await Promise.all(Array.from({ length: 100 }, (_, i) => aviso(s2.id, String(6001 + i % 20))));
  prueba("20 pagos avisados 5 veces cada uno: ninguno se pierde", fila(`rooms/${s2.id}`).data.participants.every(p => p.paid && p.paymentId === String(6000 + Number(p.id))));
  const repetidos = listar("auditLog", d => d.evento === "pago_confirmado" && d.sala === s2.id).size;
  prueba("cada pago se confirma una sola vez en el registro", repetidos === 20, `${repetidos} confirmaciones`);
  pagoMp("6100", s2.id, "1"); await aviso(s2.id, "6100");
  prueba("si alguien paga dos veces, queda avisado en el registro", cuentaAuditoria("pago_duplicado") === 1);
  const s3 = await crearSala("tok-ana", 2, 2000); pagoMp("6200", s3.id, "1");
  trasLeer = () => aviso(s3.id, "6200");
  const borrado = await pedir("DELETE", `/api/rooms/${s3.id}`, { token: "tok-ana" });
  prueba("borrar la sala justo cuando entra un pago no destruye la constancia", borrado.status !== 200 || !listar("auditLog", d => d.evento === "pago_confirmado" && d.sala === s3.id).size, "sala borrada con un pago confirmado");

  titulo("9. Fuerza bruta y abuso de recursos");
  let ip = ipNueva(), c = [];
  for (let i = 0; i < 35; i++) c.push((await pedir("POST", `/api/rooms/ZZZZ/pay/1`, { ip })).status);
  prueba("generar links de pago tiene límite", c.includes(429));
  ip = ipNueva(); c = [];
  for (let i = 0; i < 200; i++) c.push((await pedir("GET", `/api/rooms/ZZ${i}`, { ip })).status);
  prueba("adivinar códigos de sala se corta rápido", c.includes(429), "200 intentos seguidos sin freno");
  ip = ipNueva();
  let bien = true; for (let i = 0; i < 300; i++) bien &&= (await pedir("GET", `/api/rooms/${sala.id}`, { ip })).status === 200;
  prueba("(pero 15 amigos en el mismo wifi mirando la sala no se bloquean)", bien);
  let antes = escrituras;
  await Promise.all(Array.from({ length: 1500 }, () => pedir("POST", `/api/webhook?roomId=${sala.id}&type=payment&data.id=1`)));
  await Promise.all(Array.from({ length: 500 }, () => pedir("GET", "/api/mp-oauth/callback?code=x&state=y")));
  await Promise.all(Array.from({ length: 500 }, () => pedir("POST", "/api/csp-report", { cuerpo: { "csp-report": {} } })));
  prueba("2500 pedidos anónimos desde muchas IP no agotan la cuota de escrituras", escrituras - antes <= 600, `${escrituras - antes} escrituras en Firestore`);
  antes = escrituras; c = [];
  for (let i = 0; i < 80; i++) c.push((await pedir("POST", "/api/rooms", { token: "tok-mallo", cuerpo: { title: "T", total: 100, participants: ["a", "b"] } })).status);
  prueba("una cuenta no puede crear salas sin fin cambiando de IP", c.includes(429), "80 salas seguidas sin freno");

  titulo("11. Script en un nombre (XSS)");
  r = await pedir("POST", "/api/rooms", { token: "tok-ana", cuerpo: { title: "<img src=x onerror=1>", total: 100, participants: ["<b>a", "b"] } });
  const html = require("fs").readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf8");
  const esc = new Function(html.match(/function esc\(s\)\{[\s\S]*?\n\}/)[0] + ";return esc")();
  prueba("esc() neutraliza etiquetas, comillas y ampersands", !/[<>"']/.test(esc(`<img src="x" onerror='1'>`)));
  prueba("la CSP impide scripts de otros dominios", /script-src 'self' 'unsafe-inline' https:\/\/www\.gstatic\.com https:\/\/apis\.google\.com;/.test(r.cabeceras["content-security-policy"]));
  const celda = html.match(/function celdaCSV\(v\)\{[\s\S]*?\n\}/);
  const csv = celda ? new Function(celda[0] + ";return celdaCSV")() : v => `"${String(v).replace(/"/g, '""')}"`;
  prueba("un nombre con fórmula no se ejecuta en el Excel del admin", ["=1+1", "+1", "-1", "@A", "\t=1"].every(v => csv(v).startsWith(`"'`)), csv(`=HYPERLINK("http://malo","ver")`));

  titulo("12 y 13. Subir archivos e inyección en la base");
  for (const ruta of ["/api/upload", "/upload", "/subir"]) prueba(`no existe ${ruta}`, (await pedir("POST", ruta, { cuerpo: {} })).status === 404);
  for (const id of ["'%20OR%20'1'='1", "a%2Fb", "..%2F..%2FmpTokens%2Fana", "__proto__", "%7B%22$ne%22:1%7D"])
    prueba(`ID malicioso ${decodeURIComponent(id)} rechazado`, (await pedir("GET", `/api/rooms/${id}`)).status === 400);
  r = await pedir("POST", "/api/rooms", { token: "tok-ana", cuerpo: { title: { $ne: 1 }, total: 100, participants: [{ a: 1 }, "b"] } });
  prueba("objetos donde va texto, rechazados", r.status === 400);

  titulo("Extra. Conexión con Mercado Pago");
  r = await pedir("GET", "/api/mp-oauth/url", { token: "tok-ana" });
  const state = new URL(r.json.url).searchParams.get("state");
  prueba("el state no es el uid", state !== "ana" && state.length === 64);
  r = await pedir("GET", "/api/mp-oauth/callback?code=x&state=ana");
  prueba("state inventado no conecta nada", /state_invalido/.test(r.cabeceras.location) && fila("mpTokens/ana").data.accessToken === "MP-ANA");
  fallarBorrado = true; r = await pedir("POST", "/api/mp-oauth/disconnect", { token: "tok-ana" }); fallarBorrado = false;
  prueba("si falla la desconexión, no dice que salió bien", r.status >= 500, r.status);
  conectarMp("beto", "MP-BETO", "222", { expiresAt: Date.now() + 864e5 });
  alRenovar = async () => { await pedir("POST", "/api/mp-oauth/disconnect", { token: "tok-beto" }); };
  await pedir("GET", "/api/mp-oauth/status", { token: "tok-beto" });
  prueba("desconectar durante una renovación no revive el token", !fila("mpTokens/beto"));
  alRenovar = async () => {};

  log(`\n${total - fallas} de ${total} ataques resistidos${fallas ? ` — ${fallas} VULNERABLES` : ""}\n`);
  process.exit(fallas ? 1 : 0);
}
main().catch(e => { log(e); process.exit(2); });
