<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg">
    <img src="assets/logo-light.svg" alt="hello-env" width="420">
  </picture>
</p>

<p align="center">
  <b>Tus <code>.env</code>, cifrados con Windows Hello o Touch ID.</b><br>
  Cada vez que algo quiere leer los secretos, el sistema te pide huella, cara o PIN.
</p>

<p align="center">
  <img alt="Windows 10/11" src="https://img.shields.io/badge/Windows-10%20%7C%2011-0078D4?logo=windows&logoColor=white">
  <img alt="macOS 10.15+" src="https://img.shields.io/badge/macOS-10.15%2B-000000?logo=apple&logoColor=white">
  <img alt="Node 18+" src="https://img.shields.io/badge/node-%E2%89%A518-5FA04E?logo=nodedotjs&logoColor=white">
  <img alt="Sin dependencias" src="https://img.shields.io/badge/dependencias-0-22d3ee">
  <img alt="Licencia MIT" src="https://img.shields.io/badge/licencia-MIT-6366f1">
</p>

---

Un `.env` en claro lo puede leer cualquiera que llegue a tu disco: un infostealer, un script que no debería o un agente de IA con demasiada mano. **hello-env** lo cambia por un `.env.enc` cuya clave vive en el chip de seguridad de tu equipo, atada a tu gesto: el **TPM** con **Windows Hello** en Windows, el **Secure Enclave** con **Touch ID** en Mac.

- 🔐 **La clave no se puede exportar** ni usar sin tu gesto. Lo exige el sistema, no hello-env.
- 👆 **Huella en cada uso**, sin caché: cada `npm run dev` pide confirmación.
- 🪪 **El diálogo dice quién lo pide** (`"node scripts/migrar.js"`, `claude > bash > node`…). Si no lo has pedido tú, Cancelar.
- 🗂️ **Varios `.env`** (`.env.local`, `.env.prod`…) con **una sola huella**, y cada script carga solo los de su modo.
- 🧯 **Frase de recuperación** opcional, por si un día pierdes la clave de Hello.
- 📦 **Cero dependencias**: Node y la API del sistema, nada más.

```text
PS> npm run dev

> hello-env run -f .env.enc -f .env.local.enc -- next dev

  ┌─ Windows Hello ─────────────────────────────────────────┐
  │ hello-env: "next dev" quiere descifrar .env.enc,        │
  │ .env.local.enc                                          │
  │ Carpeta: C:\proyectos\mi-app                            │
  │ Lanzado desde: WindowsTerminal > powershell > node      │
  │                                   [ huella ] [Cancelar] │
  └─────────────────────────────────────────────────────────┘

  ▲ Next.js  - Local: http://localhost:3000
```

## Empezar

**Necesitas** Node 18 o superior y:

- **Windows 10/11** con Windows Hello configurado (PIN, huella o cara), o
- **macOS 10.15+** en un Mac con Secure Enclave (Apple Silicon, o Intel con chip T2) y las herramientas de línea de comandos de Xcode (`xcode-select --install`; `init` te las instala si faltan). Sin Touch ID funciona igual, pidiendo la contraseña del Mac.

```powershell
npm i -D hello-env
npx hello-env init
```

`init` es un asistente que **pregunta antes de tocar nada** y se puede repetir sin miedo (lo que ya está hecho se salta):

| Paso | Qué hace |
|---|---|
| **1. Windows Hello / Touch ID** | En Windows, si Hello no está configurado, abre *Configuración > Opciones de inicio de sesión* y te espera. En Mac, si faltan las herramientas de Xcode, abre su instalador y te espera. |
| **2. Clave** | La crea en el TPM (Windows) o en el Secure Enclave (Mac). Pide tu gesto. |
| **3. `.env*` → `.env*.enc`** | Encuentra tus `.env`, te deja elegir cuáles cifrar, los cifra juntos, ofrece frase de recuperación, comprueba que se descifran y borra los originales. Deja en paz `.env.example` y similares. |
| **4. `.gitignore`** | Añade los `.env` y sus `.enc` (estos solo se abren en tu equipo, en git no sirven). |
| **5. `package.json`** | Te enseña cómo quedaría cada script con `hello-env run` y lo cambia si dices que sí, sin reformatear el fichero. |

Y ya está: `npm run dev` te pide la huella y arranca con tus variables. En el disco no queda nada en claro.

## Cómo funciona

```mermaid
flowchart LR
  A["npm run dev"] --> B["hello-env run"]
  B --> C{"Windows Hello / Touch ID<br/>huella / cara / PIN"}
  C -- "Cancelar" --> X["Nada se descifra"]
  C -- "OK" --> D["TPM / Secure Enclave<br/>desenvuelve la clave de datos"]
  D --> E["AES-256-GCM<br/>.env.enc → memoria"]
  E --> F["next dev<br/>con las variables"]
```

- Cada `.env.enc` va cifrado con **AES-256-GCM** usando una clave de datos aleatoria.
- Esa clave de datos va envuelta con una clave que pide el gesto **en cada uso**:
  - **Windows:** RSA-2048 de Windows Hello (proveedor *Microsoft Passport*).
  - **Mac:** P-256 en el Secure Enclave con control de acceso `userPresence`. Se envuelve con ECIES (ECDH + HKDF-SHA256 + AES-256-GCM) y solo el chip hace el ECDH para abrir. En `~/.hello-env/keys/` queda la parte pública y un blob que solo sirve en ese Mac. El ayudante en Swift (`src/mac/hello-env-se.swift`) se compila la primera vez y se guarda en `~/Library/Caches/hello-env`.
- **Cifrar no pide Hello; descifrar, sí.** Las variables solo existen en la memoria del proceso que las pidió y de sus hijos. Solo se escriben en disco si tú lo pides (`eject`, `edit --editor`).

## Varios `.env`

Los ficheros de un proyecto se cifran **juntos**: comparten clave de datos y frase, así que abrir `.env` + `.env.local` pide **una sola huella**. Si mañana aparece un `.env.staging`, otro `init` lo suma al grupo.

Cada script carga solo lo de su modo, con la convención de Next y Vite (cada fichero pisa a los anteriores):

| Script | Ficheros, en orden |
|---|---|
| `dev` | `.env` → `.env.local` → `.env.development` / `.env.dev` → `.env.development.local` |
| `build` `start` `serve` `preview` | `.env` → `.env.local` → `.env.production` / `.env.prod` → `.env.production.local` |
| `test` | `.env` → `.env.test` → `.env.test.local` |

Así `npm run dev` **nunca** recibe los secretos de producción. Lo que no encaja en ningún modo se usa a mano:

```powershell
npx hello-env run -f .env.enc -f .env.staging.enc -- node scripts/deploy.js
```

### Cifrar solo algunos

¿Tu `.env` es de sandbox y solo te importa proteger `.env.prod`? Elígelo en la lista que enseña `init`, o díselo directamente:

```powershell
npx hello-env init .env.prod
```

El `.env` se queda en claro y `npm run dev` no pide nada. `npm run build` pide la huella, y lo de `.env.prod` manda sobre lo que Next o Vite lean del `.env`.

## Editar

```powershell
npx hello-env edit .env.prod
```

Pide la huella y abre un editor en la propia terminal. **Todo ocurre en memoria:** no escribe ninguna copia en claro en el disco. Al guardar, cifra de nuevo y te dice qué variables cambiaron, sin enseñar valores.

| Tecla | |
|---|---|
| `Ctrl+S` | Guardar y salir |
| `Ctrl+X` | Salir (si hay cambios, pregunta) |
| `Ctrl+F` / `F3` | Buscar / siguiente |
| `Ctrl+Z` | Deshacer |
| `Ctrl+K` | Borrar la línea |

¿Prefieres tu editor? `npx hello-env edit .env.prod --editor notepad` (o `vim`, `code`…).

> **Ojo:** con `--editor`, mientras editas hay una copia en claro en una carpeta temporal tuya, fuera del proyecto. Se borra al terminar, también con Ctrl+C. VS Code, Cursor y similares guardan además su propio historial local: desactívalo (`workbench.localHistory.enabled`) o no uses `--editor`.

## Comandos

| Comando | Para qué |
|---|---|
| `hello-env init [FICHEROS…] [--yes]` | Asistente: deja el proyecto listo. |
| `hello-env run [-f F]… [--override] -- CMD` | Descifra (una huella) y ejecuta `CMD` con las variables. |
| `hello-env edit [F] [--editor CMD]` | Edita el fichero en la terminal, sin copia en disco, y lo vuelve a cifrar (una huella). |
| `hello-env set NOMBRE [-f F]` | Pide el valor **oculto** (no queda en el historial) y lo guarda. |
| `hello-env unset NOMBRE [-f F]` | Quita una variable. |
| `hello-env decrypt [-f F] [--recovery]` | Saca el `.env` en claro por pantalla. |
| `hello-env encrypt [ENTRADA] [--recovery] [--rm]` | Cifra un fichero suelto. |
| `hello-env recover [-f F]…` | Vuelve a atar los ficheros a Hello usando la frase. |
| `hello-env eject [-f F]… [--recovery]` | Deshace `init`: deja los `.env` en claro y limpia los scripts. |
| `hello-env delete-key --yes` | Borra la clave (de Windows Hello o del Secure Enclave). |

Sin `-f`, los comandos usan `.env.enc`; `edit`, si no existe, usa el único `.env*.enc` que haya; `eject` y `recover` usan todos los `.env*.enc` de la carpeta.

### Desde código

```js
// Igual que dotenv: pide Windows Hello / Touch ID y rellena process.env
require('hello-env').config();

// Varios ficheros, cada uno pisa al anterior
require('hello-env').config({ path: ['.env.enc', '.env.local.enc'] });
```

## Recuperación

Si reseteas el PIN de Windows Hello, reinstalas el sistema, cambias de equipo o se estropea el chip, **la clave se pierde**. Sin frase de recuperación, tus `.env.enc` ya no los abre nadie.

- `init` te ofrece una **frase de recuperación**. Guárdala en un gestor de contraseñas (por ejemplo **1Password**, **Bitwarden** o **KeePass**), nunca en un fichero ni en el proyecto. Si dices que no, te explica qué perderías y te lo vuelve a preguntar una vez.
- La frase **no se guarda en ningún sitio**: el fichero solo lleva la clave de datos cifrada con una clave derivada de ella (scrypt, N=2¹⁷).
- Con la frase:

```powershell
npx hello-env init         # crea la clave nueva
npx hello-env recover      # vuelve a atar los .env.enc a Hello
npx hello-env eject --recovery   # o sácalos en claro, sin Hello ni Touch ID
```

**De Windows a Mac (o al revés):** cada `.env.enc` queda atado al equipo donde se cifró. Para llevarlo a otro, cópialo y en el equipo nuevo ejecuta `init` y luego `recover` con la frase. Si lo intentas abrir sin hacer eso, hello-env te avisa de que viene de otro equipo antes de pedirte la huella.

> **Ojo:** con el `.env.enc` y la frase, cualquiera abre los secretos sin tu huella. Por eso tiene que ser larga y aleatoria.

## Quitarlo de un proyecto

```powershell
npx hello-env eject
npm uninstall hello-env
```

`eject` escribe los `.env` en UTF-8 (nunca pisa uno que exista), comprueba que coinciden antes de borrar los `.enc`, quita `hello-env run` de los scripts y pregunta si borrar la clave. Por defecto no la borra, porque otros proyectos pueden usarla.

Si desinstalas **sin** `eject`, no se pierde nada: los secretos siguen en los `.enc` y la clave sigue en el equipo. Solo fallarán los scripts hasta que lo reinstales.

## Qué protege y qué no

| Situación | |
|---|---|
| Alguien copia tu disco o se lleva el equipo | ✅ Sin ese chip y tu gesto, no se descifra |
| Un infostealer busca `.env` | ✅ Se lleva `.env.enc`, que sin tu gesto no sirve |
| Un script o agente de IA intenta leer los secretos | ✅ Te sale un Windows Hello / Touch ID que no pediste, con quién lo pide. Cancelar |
| Un virus llama a la API del sistema directamente | ✅ Le sale el mismo diálogo y necesita tu gesto (aunque puede mentir en el texto) |
| Un virus lee la memoria de un proceso que ya tiene los secretos | ❌ Ninguna herramienta local lo evita: descifra solo lo que necesites |
| Un keylogger captura tu PIN de Hello o la contraseña del Mac | ⚠️ Usa huella o cara en vez de PIN o contraseña |
| Frase de recuperación débil | ⚠️ Cae por fuerza bruta: que sea larga y aleatoria |

### ¿Y las alternativas?

| | hello-env | varlock | 1Password CLI | dotenvx |
|---|---|---|---|---|
| Clave en el chip (TPM / Secure Enclave) | ✅ | ✅ | Opcional | ❌ (fichero) |
| Gesto atado a la clave | ✅ | ❌ (solo diálogo) | — | ❌ |
| Pide el gesto cada vez | ✅ | 5 min de caché | ~10 min de sesión | ❌ |
| Gratis y sin cuenta | ✅ | ✅ | ❌ | ✅ |
| Multiplataforma | Windows y macOS | ✅ | ✅ | ✅ |

## Formato de `.env.enc`

JSON legible con `format: "hello-env/1"`, `alg: "AES-256-GCM"`, `key` (nombre de la clave), `wrapped` (clave de datos envuelta: RSA-2048 PKCS#1 v1.5 en Windows; en Mac, `HESE1` + huella de la clave + pública efímera + AES-GCM), `recovery` (opcional: scrypt + AES-GCM) e `iv` / `tag` / `data`. La cabecera va autenticada en el GCM.

## Desarrollo

```powershell
npm test                 # tests offline con Windows Hello y Secure Enclave simulados
npm run test:hello       # contra Windows Hello / Touch ID real: 3 gestos, clave de prueba aparte
npm run test:cli-real    # todos los comandos contra el gesto real: ~10 gestos
```

En Windows, cada llamada a Hello tarda unos 2 s, porque el helper (`src/hello.ps1`) compila su C# en cada ejecución. En Mac, la primera vez se compila el ayudante en Swift (unos segundos) y después es inmediato.

## Licencia

[MIT](LICENSE)
