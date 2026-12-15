// ═══════════════════════════════════════════════════════════════════════════════
// COPIAS DE SEGURIDAD — ver respaldo/LEEME.md
//
//   npm run respaldo                              crea una copia cifrada
//   npm run restaurar -- <archivo>                solo la revisa, no escribe nada
//   npm run restaurar -- <archivo> --escribir --proyecto=<id>
//                                                 repone lo que FALTA
//   ... --pisar                                   además reemplaza lo que existe
//
// 🔒 La copia incluye los tokens de Mercado Pago de los organizadores: se guarda
//    cifrada (AES-256-GCM) con RESPALDO_CLAVE. Sin esa clave no se puede abrir.
// ═══════════════════════════════════════════════════════════════════════════════
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "..", ".env"), quiet: true });
const fs     = require("fs");
const crypto = require("crypto");
const zlib   = require("zlib");
const { isDeepStrictEqual } = require("util");
const { initializeApp, cert } = require("firebase-admin/app");
const { getAuth }      = require("firebase-admin/auth");
const { getFirestore } = require("firebase-admin/firestore");

const CARPETA   = process.env.RESPALDO_CARPETA || path.join(__dirname, "..", "respaldos");
const CONSERVAR = 30;               // copias que se guardan; las más viejas se borran
const MAX_REGISTROS = 5000;         // últimos eventos de auditLog (cada lectura gasta cuota)
// oauthStates no se copia: son autorizaciones que vencen a los 10 minutos.
const COLECCIONES = ["rooms", "mpTokens", "meta", "auditLog"];
const NOMBRE = /^paga-raton-[\dT-]+\.respaldo$/;

class Aviso extends Error {}        // errores para mostrar tal cual, sin detalle técnico

// ─── Conexión ─────────────────────────────────────────────────────────────────
function conectar() {
  // Emulador: solo proyectos "demo-", que no existen en Google.
  if (process.env.FIRESTORE_EMULATOR_HOST) {
    const projectId = process.env.GCLOUD_PROJECT || "";
    if (!projectId.startsWith("demo-")) throw new Aviso("Con el emulador, el proyecto tiene que empezar con demo-");
    initializeApp({ projectId });
    return projectId;
  }
  const b64 = process.env.FIREBASE_SERVICE_ACCOUNT_JSON || "";
  if (!b64) throw new Aviso("Falta FIREBASE_SERVICE_ACCOUNT_JSON en el archivo .env");
  let cuenta;
  try { cuenta = JSON.parse(Buffer.from(b64, "base64").toString()); }
  catch { throw new Aviso("FIREBASE_SERVICE_ACCOUNT_JSON no es válida: tiene que ser el JSON en base64"); }
  initializeApp({ credential: cert(cuenta) });
  return cuenta.project_id;
}

// ─── Cifrado ──────────────────────────────────────────────────────────────────
// Archivo: marca (4) + sal (16) + iv (12) + etiqueta (16) + datos cifrados
const MARCA = Buffer.from("PRR1");
function claveDe(sal) {
  const clave = process.env.RESPALDO_CLAVE || "";
  if (clave.length < 16) throw new Aviso("RESPALDO_CLAVE falta o es corta: usá 16 caracteres o más en el archivo .env");
  return crypto.scryptSync(clave, sal, 32);
}
function cifrar(objeto) {
  const sal = crypto.randomBytes(16), iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", claveDe(sal), iv);
  const datos = Buffer.concat([c.update(zlib.gzipSync(JSON.stringify(objeto))), c.final()]);
  return Buffer.concat([MARCA, sal, iv, c.getAuthTag(), datos]);
}
function descifrar(archivo) {
  if (!fs.existsSync(archivo)) throw new Aviso(`No existe el archivo ${archivo}`);
  const b = fs.readFileSync(archivo);
  if (b.length < 49 || !b.subarray(0, 4).equals(MARCA)) throw new Aviso("El archivo no es una copia de Pagá Ratón");
  const d = crypto.createDecipheriv("aes-256-gcm", claveDe(b.subarray(4, 20)), b.subarray(20, 32), { authTagLength: 16 });
  d.setAuthTag(b.subarray(32, 48));
  let plano;
  try { plano = Buffer.concat([d.update(b.subarray(48)), d.final()]); }
  catch { throw new Aviso("No se pudo abrir la copia: la clave no es la correcta o el archivo está dañado"); }
  return JSON.parse(zlib.gunzipSync(plano));
}

// ─── Crear ────────────────────────────────────────────────────────────────────
async function leerUsuarios() {
  const usuarios = [];
  let pagina;
  do {
    const p = await getAuth().listUsers(1000, pagina);
    // Sin contraseñas a propósito: al restaurar, cada uno usa "¿Olvidaste la clave?"
    for (const u of p.users) usuarios.push({
      uid: u.uid, email: u.email || null, emailVerified: !!u.emailVerified,
      displayName: u.displayName || null, photoURL: u.photoURL || null, disabled: !!u.disabled,
      customClaims: u.customClaims || null,
      providerData: u.providerData.filter(x => x.providerId !== "password").map(x => ({
        uid: x.uid, providerId: x.providerId, email: x.email || null,
        displayName: x.displayName || null, photoURL: x.photoURL || null })),
    });
    pagina = p.pageToken;
  } while (pagina);
  return usuarios;
}

async function crear() {
  claveDe(Buffer.alloc(16)); // si falta la clave, avisar antes de leer todo
  const proyecto = conectar(), db = getFirestore();
  const copia = { version: 1, proyecto, fecha: new Date().toISOString(), colecciones: {}, usuarios: await leerUsuarios() };
  for (const nombre of COLECCIONES) {
    let consulta = db.collection(nombre);
    if (nombre === "auditLog") consulta = consulta.orderBy("fecha", "desc").limit(MAX_REGISTROS);
    const docs = {};
    (await consulta.get()).forEach(d => { docs[d.id] = d.data(); });
    // La copia es JSON: si algún día se guarda otro tipo de dato (Timestamp,
    // Buffer…), mejor enterarse acá que al restaurar.
    if (!isDeepStrictEqual(JSON.parse(JSON.stringify(docs)), docs))
      throw new Aviso(`La colección ${nombre} tiene datos que la copia no sabe guardar: hay que actualizar respaldo.js`);
    copia.colecciones[nombre] = docs;
  }

  fs.mkdirSync(CARPETA, { recursive: true });
  const archivo = path.join(CARPETA, `paga-raton-${copia.fecha.slice(0, 23).replace(/[:.]/g, "-")}.respaldo`);
  fs.writeFileSync(archivo + ".parcial", cifrar(copia));
  // Una copia que no se puede abrir no es una copia: se relee del disco.
  if (!isDeepStrictEqual(descifrar(archivo + ".parcial"), copia)) throw new Error("La copia no coincide con lo leído");
  fs.renameSync(archivo + ".parcial", archivo);

  const viejas = fs.readdirSync(CARPETA).filter(f => NOMBRE.test(f)).sort().slice(0, -CONSERVAR);
  for (const f of viejas) fs.unlinkSync(path.join(CARPETA, f));
  console.log(`✅ Copia creada y verificada: ${archivo}`);
  resumen(copia);
}

function resumen(copia) {
  console.log(`   Proyecto ${copia.proyecto}, del ${copia.fecha}`);
  for (const [nombre, docs] of Object.entries(copia.colecciones)) console.log(`   ${nombre}: ${Object.keys(docs).length}`);
  console.log(`   usuarios: ${copia.usuarios.length}`);
}

// ─── Restaurar ────────────────────────────────────────────────────────────────
async function restaurar(args) {
  const archivo = args.find(a => !a.startsWith("--"));
  if (!archivo) throw new Aviso("Decime qué archivo: npm run restaurar -- <archivo>");
  const copia = descifrar(path.resolve(archivo));
  if (copia.version !== 1) throw new Aviso(`Versión de copia desconocida: ${copia.version}`);
  console.log("✅ La copia se abre y está completa");
  resumen(copia);
  if (!args.includes("--escribir")) return console.log("\nNo se escribió nada. Para restaurar, sumá: --escribir --proyecto=<id del proyecto destino>");

  const proyecto = conectar();
  const pedido = (args.find(a => a.startsWith("--proyecto=")) || "").slice(11);
  if (pedido !== proyecto) throw new Aviso(`Por seguridad, confirmá el destino con --proyecto=${proyecto}`);
  const pisar = args.includes("--pisar"), db = getFirestore();

  for (const [nombre, docs] of Object.entries(copia.colecciones)) {
    const ids = Object.keys(docs);
    let escritos = 0;
    for (let i = 0; i < ids.length; i += 300) {
      const refs = ids.slice(i, i + 300).map(id => db.collection(nombre).doc(id));
      const actuales = await db.getAll(...refs);
      const lote = db.batch();
      let n = 0;
      for (const a of actuales) {
        // create() y no set(): si apareció recién, falla en vez de pisarlo.
        if (!a.exists) { lote.create(a.ref, docs[a.id]); n++; }
        else if (pisar && !isDeepStrictEqual(a.data(), docs[a.id])) { lote.set(a.ref, docs[a.id]); n++; }
      }
      if (n) await lote.commit();
      escritos += n;
      for (const d of await db.getAll(...refs))
        if (!d.exists || ((pisar || !actuales.find(a => a.id === d.id).exists) && !isDeepStrictEqual(d.data(), docs[d.id])))
          throw new Error(`${nombre}/${d.id} no quedó igual que en la copia`);
    }
    console.log(`   ${nombre}: ${escritos} restaurados, ${ids.length - escritos} ya estaban`);
  }

  // Cuentas: solo las que faltan, con su mismo uid (las salas se atan al uid).
  const faltan = [];
  for (let i = 0; i < copia.usuarios.length; i += 100) {
    const tanda = copia.usuarios.slice(i, i + 100);
    const hay = new Set((await getAuth().getUsers(tanda.map(u => ({ uid: u.uid })))).users.map(u => u.uid));
    faltan.push(...tanda.filter(u => !hay.has(u.uid)));
  }
  const limpio = o => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null));
  let fallidas = 0;
  for (let i = 0; i < faltan.length; i += 500) {
    const tanda = faltan.slice(i, i + 500);
    const r = await getAuth().importUsers(tanda.map(u => ({ ...limpio(u), providerData: u.providerData.map(limpio) })));
    fallidas += r.failureCount;
    for (const e of r.errors) console.error(`   ⚠️  No se pudo restaurar la cuenta ${tanda[e.index].uid}: ${e.error.message}`);
  }
  console.log(`   usuarios: ${faltan.length - fallidas} restaurados, ${copia.usuarios.length - faltan.length} ya estaban`);
  if (fallidas) throw new Aviso(`Quedaron ${fallidas} cuentas sin restaurar`);
  console.log("✅ Restauración terminada y verificada");
}

const [orden, ...args] = process.argv.slice(2);
(orden === "restaurar" ? restaurar(args) : crear()).then(() => process.exit(0), err => {
  console.error(`❌ ${err instanceof Aviso ? err.message : err.stack}`);
  process.exit(1);
});
