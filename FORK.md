# accdev292/paperclip: nuestra versión de Paperclip

La rama `accdev/main` es la versión oficial que tenemos instalada más nuestros cambios, cada uno en su commit. Es también la documentación de nuestra versión: el código, sus pruebas y la documentación del repositorio (`doc/`, `docs/`, `skills/paperclip/`) describen lo que corre, y este fichero dice qué cambia respecto a la oficial y dónde.

| | |
| --- | --- |
| Base | `v2026.1117.0` (`c0f13289`) |
| Rama | `accdev/main`. `master` es una copia de la oficial y no lleva nada nuestro |

## Cómo se mantiene

1. **Un cambio del núcleo es un commit en `accdev/main`,** con su prueba y con la documentación que cambia, en ese mismo commit. Es la regla de Paperclip («Docs updated when behavior or commands change», `AGENTS.md`, §11):
   - **la documentación del repositorio** (licencia MIT, como el código): se corrige la página que describe ese comportamiento, en su idioma;
   - **las páginas de la skill que lista `skillSources`** (`packages/paperclip-runner/spec/capability/source-contract.json`: `SKILL.md`, `api-reference.md` y otras de `references/`) no ganan, pierden ni mueven un encabezado, ni desplazan una línea: el inventario de capacidades del runner las cita por número de línea, la compilación del servidor falla si cambia (`check:capability-contract` y `check:capability-inventory`, dentro de la del runner) y regenerarlo pide el corpus externo de evals. Tampoco se añaden filas a las tablas de `api-reference.md`, que copia `scripts/generate-runner-api-reference.mjs`. Lo nuestro va en un fichero propio de `references/`, enlazado desde la última línea de `api-reference.md`, como hace Paperclip con `run-diagnostics.md`;
   - **la documentación oficial publicada** (`paperclipai/paperclip-docs`): su licencia, CC BY-NC-ND 4.0, permite leerla y compartirla tal cual, pero no publicar una copia modificada. Lo que nuestro cambio deja mal se apunta abajo, en «Fe de erratas», con la página y lo que vale en nuestra versión;
   - **una fila en «Cambios»,** abajo.
2. **Un arreglo que ya publicó Paperclip se trae con `git cherry-pick -x <commit>`, sin tocarlo.** Al pasar a una versión que ya lo lleva, el rebase del punto 3 lo reconoce por su diff y lo descarta solo. Si para traerlo hubo que resolver un conflicto, su diff ya no es el del original, el rebase no lo reconoce y hay que saltarlo con `git rebase --skip`.
3. **Cambiar de versión base:** `git rebase <etiqueta nueva> accdev/main`, si la etiqueta anterior es antecesora de la nueva (`git merge-base --is-ancestor <anterior> <nueva>`). Así el rebase compara nuestros commits con los de la versión nueva y salta los que ya lleva; con `--onto <nueva> <anterior>` no los compara, los vuelve a aplicar y chocan. Si no es antecesora, se rebasa con `--onto`: antes, `git cherry -v <nueva> accdev/main <anterior>` marca con `-` los que la nueva ya lleva, y esos se saltan con `git rebase --skip`. Después se repasan «Cambios» y «Fe de erratas»: lo que ya trae la versión nueva se quita, y lo demás se vuelve a comprobar contra su código.
4. **Este repositorio es público:** nada de una compañía, de la instalación ni de sus claves. Cómo se construye y se despliega nuestra imagen está en el repositorio de operación de la instalación, que es privado.

## Cómo llega a producción

La imagen oficial de esta base arranca `server/dist-runtime/index.mjs`, un paquete precompilado que lleva dentro todo `@paperclipai/*` (`server/scripts/bundle-runtime.mjs`), así que sustituir ficheros en una capa encima de ella no cambia lo que se ejecuta. Lo de esta rama llega a producción con la imagen compilada desde ella, con el `Dockerfile` del repositorio, y llega todo a la vez: `server/`, `packages/` y la interfaz.

## Cambios

| Commit | Qué cambia | Por qué | De dónde sale | Se quita |
| --- | --- | --- | --- | --- |
| «Sandbox bridge: let sandboxed agents reach plugin tools» | El puente del sandbox deja pasar `GET /api/plugins/tools` y `POST /api/plugins/tools/execute`, en sus dos transportes (comparten la lista); el resto de `/api/plugins` sigue fuera. Lo documentan `skills/paperclip/references/plugin-tools.md`, enlazado desde la última línea de `api-reference.md`, y el mapa de acceso `maps/agent-access-map/plugins.md` (`plugins/contributions`) | Sin ellas, un agente en sandbox recibe 403 «Route not allowed» antes de llegar al servidor y no puede usar las herramientas de los plugins. El servidor sigue aplicando su política de herramientas, y una llamada necesita una ejecución activa del agente | Nuestro. Sigue faltando en el `master` de Paperclip (comprobado en su código el 2026-11-27) | Cuando Paperclip abra esas rutas al puente |
| «Sandbox bridge: give the bridge a 60 s readiness window» | El anfitrión espera hasta 60 s a que el puente del sandbox avise de que está listo, en lugar de 200 sondeos de 50 ms (unos 10 s). Como todo comando de control del puente acaba a los 30 s, la espera va en rondas de hasta 10 s, cada una su propio comando, hasta que se cumple el plazo. Si el proceso muere, la espera sigue terminando al momento, y el error dice cuánto esperó y si el proceso seguía vivo. Vale para el puente de ficheros, el que se usa salvo con el ajuste experimental `enableSandboxDuplexBridge` y un proveedor que lo admita; el dúplex tiene su propio plazo y, si no llega, cae al de ficheros | Arrancar `node` en un sandbox recién creado tarda de 3 a 5 s, pero se han medido arranques de casi 40 s cuando el proveedor va lento. Con 10 s, la ejecución moría con «Timed out waiting for bridge readiness» antes de empezar y, si la lentitud seguía en los dos reintentos, el issue se quedaba sin ejecución | Nuestro. El `master` de Paperclip sigue con los 200 sondeos y con el tope de 30 s para todos los comandos de control (comprobado en su código el 2026-11-27) | Cuando Paperclip deje un plazo así o configurable |
| «claude-local: a 403 from a network edge is a transient failure» | Una ejecución de `claude_local` por la CLI que acaba en un 403 sin el id de petición de la API de Anthropic (la página de un edge o de un proxy, como «Attention Required! \| Cloudflare» o un «Forbidden») sale `claude_transient_upstream` y no `claude_auth_required`, así que sigue el reintento acotado y no abre tarjeta de conexión. Un 403 que contestó la API de Anthropic y cualquier 401 siguen siendo fallo de autenticación. Lo documenta `doc/connections/AI-CONNECTIONS.md` («Runtime isolation») | La CLI da todo 401 y 403 como «Failed to authenticate». En esta base, un `claude_auth_required` no se reintenta: deja el issue `in_progress` sin ejecución y abre una tarjeta de conexión en cada issue. Durante una incidencia de Anthropic, Cloudflare puede devolver ese 403 a las peticiones de todos los agentes durante minutos | Nuestro. Paperclip tiene abierta la #21351, con el mismo fin y otra regla (marcas del HTML y del cuerpo del error), que además cambia el servidor; no está en su `master` ni en ninguna versión (comprobado el 2026-11-27) | Cuando Paperclip deje de tomar el 403 de un edge por un fallo de autenticación |

## Fe de erratas de la documentación oficial

De `paperclipai/paperclip-docs` en la etiqueta `docs/v2026.1117.0`, la que documenta la base. Cada fila es una página que nuestra versión deja mal o incompleta.

| Página | Qué dice | En nuestra versión |
| --- | --- | --- |
| `docs/reference/api/plugins.md`, «Registry and discovery», `GET /api/plugins/tools` y `POST /api/plugins/tools/execute` | Las rutas, sin decir desde dónde se llaman | También responden desde una ejecución en sandbox, por el puente (`skills/paperclip/references/plugin-tools.md`) |
| `docs/reference/adapters/sandbox-providers.md`, «Reliability tuning» | Los ajustes del puente, sin el plazo de arranque | El anfitrión espera hasta 60 s a que el puente avise de que está listo |

## Lo que no es código

- **Cliente de PostgreSQL en la imagen.** La imagen de la instalación añade `pg_dump` y `psql` del mismo número mayor que la base. Sin `pg_dump`, la copia automática de la base (`runDatabaseBackup`, `packages/db/src/backup-lib.ts`) cae sin avisar a su motor JavaScript, que escribe el volcado entero sin comprimir antes de comprimirlo; con él, comprime al vuelo. Ninguna página oficial dice qué motor se usa. Cuando la imagen se compile desde esta rama, va en su `Dockerfile`.
