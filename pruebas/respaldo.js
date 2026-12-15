// ═══════════════════════════════════════════════════════════════════════════════
// SIMULACRO DE DESASTRE — `npm run simulacro`
// Carga datos en los emuladores oficiales de Firebase, hace una copia, BORRA
// todo, restaura y compara. Usa un proyecto "demo-": no puede tocar producción.
// ═══════════════════════════════════════════════════════════════════════════════
const fs = require("fs"), os = require("os"), path = require("path");
const { spawnSync, spawn } = require("child_process");
const { isDeepStrictEqual } = require("util");
const { initializeApp } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");
const { getFirestore } = require("firebase-admin/firestore");

const PROYECTO = process.env.GCLOUD_PROJECT || "";
if (!process.env.FIRESTORE_EMULATOR_HOST || !process.env.FIREBASE_AUTH_EMULATOR_HOST || !PROYECTO.startsWith("demo-")) {
  console.error("Esto borra datos: solo corre con los emuladores. Usá: npm run simulacro"); process.exit(1);
}
const carpeta = fs.mkdtempSync(path.join(os.tmpdir(), "respaldo-"));
const entorno = { ...process.env, RESPALDO_CARPETA: carpeta, RESPALDO_CLAVE: "clave-solo-para-el-simulacro", FIREBASE_SERVICE_ACCOUNT_JSON: "" };
const correr = (args, extra = {}) => {
  const r = spawnSync(process.execPath, [path.join(__dirname, "..", "respaldo", "respaldo.js"), ...args], { env: { ...entorno, ...extra }, encoding: "utf8" });
  return { ok: r.status === 0, texto: r.stdout + r.stderr };
};
initializeApp({ projectId: PROYECTO });
const db = getFirestore(), COLS = ["rooms", "mpTokens", "meta", "auditLog"];
let fallas = 0;
const prueba = (nombre, bien, detalle) => { if (!bien) fallas++; console.log(`  ${bien ? "✅" : "❌"} ${nombre}${bien ? "" : `\n${detalle || ""}`}`); };
async function todo() {
  const t = {};
  for (const c of COLS) { t[c] = {}; (await db.collection(c).get()).forEach(d => { t[c][d.id] = d.data(); }); }
  t.usuarios = (await getAuth().listUsers()).users.map(u => [u.uid, u.email, u.emailVerified, u.displayName, u.providerData.map(p => p.providerId).filter(p => p !== "password")]).sort();
  return t;
}
async function borrarTodo() {
  for (const c of COLS) await db.recursiveDelete(db.collection(c));
  const { users } = await getAuth().listUsers(); if (users.length) await getAuth().deleteUsers(users.map(u => u.uid));
}

async function main() {
  await borrarTodo();
  const lote = db.batch();
  for (let i = 0; i < 350; i++) lote.set(db.doc(`rooms/SALA${i}`), {
    id: `SALA${i}`, title: `Asado ñandú 🥩 "${i}"`, total: 3000 + i, mpAlias: "ANA", adminUid: "ana", createdAt: "2026-12-01T00:00:00.000Z",
    participants: [{ id: "1", name: "José", paid: true, paymentId: "123", paidAt: "2026-12-02T00:00:00.000Z" }, { id: "2", name: "Lía", paid: false, paymentId: null, paidAt: null }] });
  lote.set(db.doc("mpTokens/ana"), { accessToken: "TOKEN-SECRETO", refreshToken: null, userId: "111", expiresAt: 1900000000000 });
  lote.set(db.doc("meta/migraciones"), { tokensDeSalas: "2026-10-05T00:00:00.000Z", salasLimpiadas: 3 });
  for (let i = 0; i < 40; i++) lote.set(db.doc(`auditLog/e${i}`), { evento: "pago_confirmado", fecha: new Date(1.7e12 + i * 1000).toISOString() });
  await lote.commit();
  await getAuth().createUser({ uid: "ana", email: "ana@prueba.test", password: "prueba123", emailVerified: true, displayName: "Ana" });
  await getAuth().importUsers([{ uid: "beto", email: "beto@prueba.test", emailVerified: true, displayName: "Beto", providerData: [{ uid: "g1", providerId: "google.com", email: "beto@prueba.test" }] }]);
  const antes = await todo();

  console.log("\nCopia");
  let r = correr(["crear"]);
  const archivo = path.join(carpeta, fs.readdirSync(carpeta)[0] || "nada");
  prueba("se crea y se verifica", r.ok && archivo.endsWith(".respaldo"), r.texto);
  prueba("cifrada: el token de Mercado Pago no se puede leer", !fs.readFileSync(archivo).includes("TOKEN-SECRETO"));
  prueba("sin RESPALDO_CLAVE no crea una copia sin cifrar", !correr(["crear"], { RESPALDO_CLAVE: "" }).ok && fs.readdirSync(carpeta).length === 1);
  prueba("con otra clave no se abre", /clave no es la correcta/.test(correr(["restaurar", archivo], { RESPALDO_CLAVE: "otra-clave-distinta-123" }).texto));
  const rota = fs.readFileSync(archivo); rota[rota.length - 5] ^= 1;
  fs.writeFileSync(archivo + ".rota", rota);
  prueba("si el archivo se dañó, avisa", /dañado/.test(correr(["restaurar", archivo + ".rota"]).texto)); fs.unlinkSync(archivo + ".rota");

  console.log("\nDesastre: se borra TODO");
  await borrarTodo();
  const vacio = await todo();
  prueba("la base quedó vacía", COLS.every(c => !Object.keys(vacio[c]).length) && !vacio.usuarios.length);
  prueba("revisar la copia no escribe nada", correr(["restaurar", archivo]).ok && isDeepStrictEqual(await todo(), vacio));
  prueba("sin confirmar el proyecto destino, se niega", !correr(["restaurar", archivo, "--escribir", "--proyecto=otro"]).ok && isDeepStrictEqual(await todo(), vacio));
  r = correr(["restaurar", archivo, "--escribir", `--proyecto=${PROYECTO}`]);
  prueba("la restauración termina bien", r.ok, r.texto);
  prueba("salas, tokens, registro y cuentas quedaron idénticos", isDeepStrictEqual(await todo(), antes));

  console.log("\nLa app funciona con los datos restaurados");
  const srv = spawn(process.execPath, [path.join(__dirname, "..", "server.js")], { env: { ...entorno, PORT: "3988", NODE_ENV: "production", ADMIN_SEED_PASSWORD: "" }, stdio: "ignore" });
  let sala = null;
  for (let i = 0; i < 60 && !sala; i++) { await new Promise(f => setTimeout(f, 500)); sala = await fetch("http://127.0.0.1:3988/api/rooms/SALA7").then(x => x.ok ? x.json() : null).catch(() => null); }
  srv.kill();
  prueba("el server.js real muestra una sala restaurada", sala?.title === antes.rooms.SALA7.title && sala.participants[0].paid === true);

  console.log("\nPérdida parcial");
  await db.doc("rooms/SALA1").delete(); await db.doc("rooms/SALA2").update({ title: "Cambiada después de la copia" });
  correr(["restaurar", archivo, "--escribir", `--proyecto=${PROYECTO}`]);
  prueba("repone lo borrado", isDeepStrictEqual((await db.doc("rooms/SALA1").get()).data(), antes.rooms.SALA1));
  prueba("no pisa lo que cambió después", (await db.doc("rooms/SALA2").get()).data().title === "Cambiada después de la copia");
  correr(["restaurar", archivo, "--escribir", `--proyecto=${PROYECTO}`, "--pisar"]);
  prueba("con --pisar vuelve todo al estado de la copia", isDeepStrictEqual((await db.doc("rooms/SALA2").get()).data(), antes.rooms.SALA2));

  console.log("\nRotación");
  for (let i = 10; i < 45; i++) fs.writeFileSync(path.join(carpeta, `paga-raton-2020-01-${i}T00-00-00-000.respaldo`), "x");
  fs.writeFileSync(path.join(carpeta, "otra-cosa.txt"), "x");
  correr(["crear"]);
  const quedan = fs.readdirSync(carpeta);
  prueba("conserva las 30 más nuevas y no toca otros archivos", quedan.filter(f => f.endsWith(".respaldo")).length === 30 && quedan.includes(path.basename(archivo)) && quedan.includes("otra-cosa.txt"));

  fs.rmSync(carpeta, { recursive: true });
  console.log(fallas ? `\n❌ ${fallas} pruebas fallaron\n` : "\n✅ Simulacro superado: la copia sirve\n");
  process.exit(fallas ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(2); });
