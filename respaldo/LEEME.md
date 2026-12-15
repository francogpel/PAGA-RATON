# Copias de seguridad

Copia las salas, las conexiones de Mercado Pago, el registro de auditoría (últimos 5000 eventos) y las cuentas de usuario. El archivo va cifrado y se guardan las 30 copias más nuevas.

## Preparación (una sola vez)

En el archivo `.env` de la raíz del proyecto (no se sube a git):

```
FIREBASE_SERVICE_ACCOUNT_JSON=   el mismo valor que está en Render
RESPALDO_CLAVE=                  una clave inventada, de 16 caracteres o más
RESPALDO_CARPETA=                opcional: otra carpeta, por ejemplo una sincronizada con la nube
```

**Guardá `RESPALDO_CLAVE` también fuera de esta PC** (en tu gestor de contraseñas). Sin ella las copias no se pueden abrir.

Después, para hacer la primera copia y programarla todos los días a las 21:00:

```
powershell -ExecutionPolicy Bypass -File respaldo\programar.ps1
```

## Uso

| Orden | Qué hace |
|---|---|
| `npm run respaldo` | Crea una copia ahora |
| `npm run restaurar -- <archivo>` | Revisa una copia, sin escribir nada |
| `npm run restaurar -- <archivo> --escribir --proyecto=<id>` | Repone solo lo que falta |
| Lo mismo con `--pisar` | Además vuelve lo existente al estado de la copia. **Cuidado: se pierden los pagos posteriores** |
| `npm run simulacro` | Prueba todo el ciclo (copiar, borrar, restaurar) en los emuladores, sin tocar producción |

Requisitos del simulacro: Java 21 y la herramienta `firebase` (`npm install -g firebase-tools`).

## Para tener en cuenta

- Las contraseñas no se copian. Quien entraba con email tiene que usar "¿Olvidaste la clave?" después de una restauración; quien entraba con Google, no.
- Mercado Pago renueva los tokens: si la copia es vieja, algún organizador puede tener que volver a conectar su cuenta.
- Lo ocurrido después de la última copia no se recupera.
- Conviene correr el simulacro cada tanto y revisar que siga habiendo copias nuevas.
