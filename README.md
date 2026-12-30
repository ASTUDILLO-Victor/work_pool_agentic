# Harness

Work Pool de agentes, versión local. El diseño está en `../WORK-POOL-AGENT.md`, las mediciones de la ejecución sin interfaz en `../SPIKE-0-RESULTADOS.md`.

## El circuito

```
submit spec ─► spec   (opcional) un agente convierte un pedido en un cambio de OpenSpec y un plan de items;
                      lo apruebas y cada item entra al circuito, uno detrás del otro (WP-ADR-028)
submit dev ─► dev     un agente (Opus) cambia el código en su propio worktree; el Harness corre los checks,
                      compara los archivos con el alcance y hace commit en la rama del item
          ─► review   otro agente, con contexto limpio y sin poder escribir, juzga el diff;
                      puede correr los checks del item (WP-ADR-018)
          ─► qa       despliega el commit exacto con Docker Compose, o se lo pide a una persona
                      (WP-ADR-033); verifica /version o la etiqueta de la imagen, corre la suite de
                      QA fijada, guarda evidencia y restaura el baseline. Si fallan pruebas, un Lead
                      (Opus, solo lectura) clasifica la causa de cada una (WP-ADR-034)
          ─► approval la persona decide en la bandeja; la aprobación queda atada al hash del commit y del diff
```

Un fallo de checks, revisión o QA de producto crea un retrabajo con los hallazgos textuales, hasta dos ciclos; después decide la persona. Las fallas de QA de producto viajan por la cadena como contrato del producto. El Harness nunca hace merge ni push.

Un fallo de infraestructura no es culpa del cambio. Pasa, por ejemplo, cuando el proveedor no responde o se agota su cuota, cuando se cae Docker o la base, o con un error inesperado. En esos casos el item queda en `retry_scheduled` y vuelve a correr más tarde (WP-ADR-037):
- **Espera:** la segunda vez corre a los 5 minutos y la tercera a los 20. Si se agotó la cuota, a los 30 y a los 90 minutos.
- **Al tercer intento fallido** cierra como antes y decide la persona.
- **Excepción:** el QA de un ambiente que despliega una persona no se reintenta solo.
- **Estado y cola:** `status <id>` muestra cuándo vuelve, y el worker, o `sweep`, lo devuelve a la cola.

Una versión más nueva del mismo cambio reemplaza a la anterior (WP-ADR-038). Pasa al mandar otra vez la misma rama a QA con un commit más nuevo, o al volver a entregar una aprobación sobre una base más nueva.
- **Qué se reemplaza:** todo lo que de la versión vieja no arrancó queda `superseded`. Eso incluye lo encolado, lo que espera un reintento, el QA que espera un despliegue que nadie reclamó, y su aprobación en la bandeja.
- **Qué no se toca:** lo que está en curso termina, pero su aprobación nace reemplazada. Una restauración nunca se reemplaza.
- **Al decidir:** una aprobación reemplazada no se puede decidir, y el mensaje dice cuál es la versión vigente. Así, la aprobación de un push sobre una base vieja ya no se puede aprobar por error.

## Clasificación de fallos de QA (WP-ADR-034)

Un QA puede fallar con la versión correcta desplegada y el ambiente sano. En ese caso, antes de decidir, un Lead clasifica cada prueba fallida en una de las cuatro clases de `estandares-qa.md`. El Lead es un agente Opus de solo lectura y no corre comandos. Lee el diff, la aplicación en el commit probado, la suite en su versión fijada, los mensajes y los logs.

| Causa | Veredicto | Sigue |
|---|---|---|
| producto | `FAILED` | retrabajo en dev; solo estas fallas son el contrato |
| datos o automatización | `BLOCKED` | tu bandeja, sin retrabajo ni contrato: la suite vive en otro repositorio |
| ambiente | `INFRA_FAILURE` | tu bandeja |

Las clases se combinan así:
- **Ambiente:** con una sola falla de ambiente, la corrida no sirve para juzgar el producto.
- **Producto:** si no hay fallas de ambiente y hay alguna de producto, el cambio falla. El retrabajo recibe también la lectura del Lead y la lista de las fallas que no son suyas.

**Límites:**
- **El veredicto lo calcula el código.** El Lead no puede convertir una falla en aprobada.
- **Ante la duda, producto.** Una falla que el Lead no clasifica, o una corrida del Lead que falla, cuenta como producto, igual que antes del Lead.
- **Cuándo corre.** Solo cuando el veredicto es `FAILED`, y con el ambiente ya liberado. Con despliegue manual, el ambiente sigue esperando la restauración de la persona.
- **Dónde queda.** La clasificación queda en la evidencia (`classification.json`) y la corrida en `runs`. `verdict.json` guarda el veredicto previo a la clasificación cuando cambió.

El perfil puede ajustar el agente con `qa.lead`. Por defecto usa esfuerzo medio, 1 USD y 10 minutos. En las dos corridas reales con demo-app tardó unos 30 s y costó entre 0,13 y 0,27 USD.

### Retrabajo de la suite (WP-ADR-041)

A veces un QA queda `BLOCKED` solo por la suite o por sus datos. Pasa cuando el Lead lo clasifica así, o cuando hay pruebas que la suite no puede correr tal como están escritas. En ese caso hay un retrabajo de la suite, en el pool `qa`, como pide la matriz 7.3:
1. **El arreglo.** Un agente arregla las pruebas en la rama `suite/<id>` del repositorio de la suite.
   - Puede escribir solo en sus carpetas de pruebas: `test/` en node:test; `api/` y `web/`, `features/` y `steps/`, en k0lmena.
   - Lee la app en el commit probado y no corre comandos.
   - No puede aflojar una aserción para aceptar lo que hace la app, salvo que el objetivo del cambio diga que ese es el comportamiento buscado.
2. **La nueva prueba.** QA vuelve a correr el mismo commit de la app con esa versión de la suite. La rama principal de la suite no se mueve.
3. **Tu decisión.** Si pasa, te llega una aprobación solo del cambio a la suite, con el comando para leer su diff.
   - **Si la aprobás,** el proyecto fija esa versión de la suite y recién ahí te llega la aprobación del cambio de la app.
   - **Si la rechazás,** todo queda como estaba.

**Límites:**
- **Uno por cadena.** Hay un retrabajo de suite por cadena, y no gasta los ciclos de retrabajo del cambio.
- **Sin encadenar.** Un QA corrido con la suite propuesta nunca genera más retrabajos: si falla, decidís vos.
- **Dentro de una entrega no hay retrabajo de suite.**
- **Lo que no toca.** Un arreglo que escribe fuera de las carpetas de pruebas se descarta. Los datos de la semilla del ambiente, que viven en el repositorio del Harness, quedan para vos.

Corrida real con Opus en demo-app: el objetivo pedía guiones bajos en lugar de guiones y la suite seguía esperando guiones. El agente cambió solo esas tres expectativas, QA pasó 7 de 7 con la suite propuesta, y entre el Lead y el agente costó 0,38 USD.

## Fallos esperados y pruebas inestables (WP-ADR-056)

**Fallo esperado.** Una prueba que falla por un bug que el equipo ya registró no dice nada nuevo del cambio que se está probando. Mientras su ticket siga abierto, el Harness no la cuenta contra el cambio.

Tienen que cumplirse tres cosas, y el Harness comprueba cada una:

1. **La prueba tiene un ticket.** Lo tiene cuando el Harness creó o encontró el ticket al aprobarse un borrador (WP-ADR-031), o cuando una persona la enlazó con `ticket link`.
2. **El gestor dice, en ese momento, que el ticket está abierto.** Un ticket cerrado significa que el bug se corrigió: la prueba tiene que volver a pasar, y si falla, falla el cambio. Si el gestor no responde o ya no tiene el ticket, la falla cuenta.
3. **El smoke de la corrida pasó.** Así se distingue el bug conocido de una aplicación caída.
   - Si el perfil marca sus pruebas de smoke con `qa.smoke`, tiene que haber corrido al menos una y tienen que haber pasado todas. Una prueba de smoke nunca se excusa.
   - Si no las marca, el smoke es el resto de la corrida: tiene que haber pasado al menos otra prueba.

```json
"qa": { "smoke": ["@smoke", "Smoke:"] }
```

Una prueba es de smoke si su nombre contiene uno de esos textos o si una de sus etiquetas es uno de ellos. Las etiquetas las informa k0lmena.

| Situación | Veredicto |
|---|---|
| Solo fallaron pruebas con ticket abierto, y el smoke pasó | `PASSED_WITH_WARNINGS`. Cada motivo nombra la prueba y su ticket, y decide la persona |
| Además falló otra prueba | `FAILED` por la otra. La esperada queda fuera de los motivos, del contrato del retrabajo y de lo que clasifica el QA Lead |
| El ticket está cerrado, el gestor no responde o el smoke no pasó | La falla cuenta como cualquier otra, y la nota dice por qué |
| La suite no terminó | `FAILED`: una corrida cortada nunca se explica con un fallo esperado |

Un fallo excusado no desaparece. Queda en la corrida como la suite lo informó, en `verdict.json`, en el evento `qa.failures_excused` y en el resultado del item.

```
npm run harness -- ticket link <proyecto> --test "<nombre de la prueba>" --issue <id> [--note "..."]
npm run harness -- ticket unlink <proyecto> --test "<nombre de la prueba>" --note "<por qué>"
npm run harness -- ticket known <proyecto>     # las pruebas con ticket y qué dice el gestor de cada uno ahora
```

`ticket link` pregunta primero al gestor: no enlaza un ticket que no existe ni uno cerrado. Enlazar y desenlazar son acciones de una persona y quedan registradas a su nombre.

**Prueba inestable.** Una prueba que pasa recién en un reintento es inestable: el veredicto no pasa de `PASSED_WITH_WARNINGS` y la evidencia conserva todos los intentos. Con k0lmena, los reintentos se fijan en el perfil:

```json
"qa": { "suite": { "kind": "k0lmena", "repo": "...", "ref": "HEAD", "profile": "api", "retries": 1 } }
```

`retries` (de 0 a 5) reemplaza el valor del `cucumber.js` de la suite. Sin él, vale lo que diga la suite. `node:test` no reintenta, así que con esa suite no se detectan pruebas inestables.

**Tasas de QA** (`QA.txt` §13.1):

```
npm run harness -- qa stats [--project <id>] [--days 30]
```

Muestra, por proyecto, las corridas, las pruebas ejecutadas, la tasa de fallos, la tasa de pruebas inestables, los fallos excusados y los retrabajos por item de QA, con la lista de las pruebas más inestables y de las excusadas. Los mismos números están en la vista Actividad de la pantalla y en `GET /api/v1/qa-stats`.

## Requisitos

- Node 22.18 o superior (se usa 24). Ejecuta TypeScript directamente, sin compilar.
- Docker Desktop en marcha.
- Claude Code con la sesión iniciada (`claude auth login`). Los hooks se ejecutan con `node` del PATH.

## Puesta en marcha

```
npm install
npm run harness -- init        # crea %USERPROFILE%\.harness\harness.env (contraseña aleatoria y carpeta de datos)
npm run harness -- db up       # PostgreSQL en 127.0.0.1:45432, con migraciones
npm run harness -- doctor      # termina en 0 si todo está listo
npm run harness -- pilot init  # crea demo-app y demo-qa en la carpeta de datos y registra el ambiente qa-demo-app
```

## Uso

```
npm run harness -- submit dev --project demo-app --goal "Agregar GET /api/word-count ..."
npm run harness -- worker --until-idle      # procesa hasta que solo queda la persona
npm run harness -- status <id>              # la cadena completa, con veredictos y motivos
npm run harness -- inbox                    # aprobaciones pendientes
npm run harness -- approve <id>             # imprime el merge; lo ejecuta la persona (con espejo: entrega, WP-ADR-032)
npm run harness -- reject <id> --note "..."
npm run harness -- project refresh <id>     # después del merge: el ambiente de QA restaura al nuevo head
```

Después de mergear un cambio que altera las pruebas que fallan en la rama base, `project add` vuelve a registrar esa lista. Por ejemplo, un arreglo que hace pasar pruebas de la línea base.

QA directo de una rama existente: `submit qa --project demo-app --branch <rama> --goal "<qué debe hacer el cambio>"`.

Integridad: `events verify` recalcula la cadena de eventos y `evidence verify <id>` recalcula la evidencia de un item de QA.

Aprobación delegada (WP-ADR-024): `approve <id> --delegated-to <agente> --note "..."` registra que decidió un agente en nombre de la persona. Sin esa opción, decide la persona.

## Dar de alta un proyecto (WP-ADR-044)

Cualquier proyecto se registra desde un archivo de perfil en JSON. El Harness no tiene código propio de ningún proyecto: `demo-app` y `mv3-inventario` son dos perfiles más, en `profiles/`.

```
npm run harness -- project add <perfil.json>                                # alta o refresco
npm run harness -- project add <perfil.json> --with <maquina.json>          # con una capa encima
npm run harness -- project add <perfil.json> --set SOURCE=C:/repos/mi-api   # da valor a ${SOURCE}
```

Un perfil mínimo, para un repositorio local sin QA:

```json
{
  "id": "price-rules",
  "repository": { "path": "C:/repos/price-rules", "branch": "main" },
  "context": ["Librería JavaScript que calcula precios. Módulos ES, sin dependencias.", "Pruebas con node:test en test/."],
  "dev": {
    "checks": [{ "command": "node", "args": ["--test"] }],
    "scopeAllow": ["src/**", "test/**"],
    "scopeDeny": [],
    "risk": "R1",
    "effort": "low",
    "budgetUsd": 2,
    "timeoutMinutes": 10
  },
  "review": { "effort": "low", "budgetUsd": 1, "timeoutMinutes": 10 }
}
```

Qué puede declarar:

- **`repository`:** un repositorio local (`path`) en el que el Harness trabaja, o uno de un equipo (`source`, con `ref` opcional) que se copia como espejo en un clon propio. En ese caso la rama base solo avanza por fast-forward, y lo aprobado se entrega en lugar de mergearse (WP-ADR-032).
  - `source` puede ser la dirección del servidor del equipo o una copia local de ese repositorio. En el servidor se lee la rama misma; en una copia local, su referencia remota (`refs/remotes/origin/<rama>`).
  - `"auth": { "secret": "<NOMBRE>", "user": "<usuario>" }` nombra un token de solo lectura para un servidor que pide identificarse (WP-ADR-052). El valor va en el archivo que indica `HARNESS_SECRET_<NOMBRE>_FILE`. `user` es el usuario de un deploy token; un token de acceso no lo necesita.
  - Con ese token el Harness refresca la base y comprueba una entrega sin usar las credenciales de la persona: nunca consulta su gestor de credenciales ni abre un diálogo. El token viaja como encabezado, solo hacia ese servidor y solo por https; no queda en ninguna dirección ni en la configuración del clon. Subir sigue siendo de la persona.
- **`context` y `contextFiles`:** lo que un agente tiene que saber del proyecto. Los workers no leen ningún `CLAUDE.md` por su cuenta.
- **`setup`:** los comandos de instalación de cada worktree. `"secrets": "npmrc"` pide los secretos que referencia la configuración de npm de la máquina; una lista los nombra uno por uno.
- **`dev`, `review` y `spec`:** los checks que corre el Harness, las zonas que un agente puede tocar y las cerradas, el riesgo, y el esfuerzo, presupuesto y tiempo de cada agente.
  - Un check con `"kind": "jest-baseline"` registra en el alta las pruebas que ya fallan en la rama base. Un cambio pasa si no agrega fallas nuevas, y los archivos de esas pruebas quedan cerrados a escritura.
- **`qa`:** la suite (`node-test` o `k0lmena`; `"ref": "HEAD"` se fija al commit que tenga la suite en el alta) y el ambiente.
  - Con `composeFile` y `port` lo despliega el Harness.
  - Con `manual.steps` y `url` lo despliega una persona (WP-ADR-033).
  - `overlay` copia archivos de construcción al checkout que se despliega.
  - `buildSecrets` nombra los secretos de la construcción.
  - `testData` declara cómo se preparan, se borran y se verifican los datos de prueba de cada corrida (WP-ADR-055). Es opcional.
- **`tracker`:** el gestor de incidencias (WP-ADR-031). Si el archivo no lo declara, se conserva el que haya puesto una persona con `project tracker`.
- **`tickets`:** `{ "template": "<archivo>" }`, la plantilla con la que el proyecto escribe sus tickets (WP-ADR-046).
- **`queue`:** `{ "classes": { "<nombre>": "P0".."P3" }, "defaultClass": "<nombre>", "maxConcurrent": <n> }`, las clases de cola del proyecto y cuántos de sus items pueden estar en manos de workers a la vez (WP-ADR-049). Todo es opcional.
- **`knowledge`:** la base de conocimiento del equipo, una carpeta de archivos o un servidor MCP (WP-ADR-050). Es opcional.
- **`codeHost`:** el servidor donde el equipo tiene sus merge requests y sus pipelines (WP-ADR-052). Es opcional.
- **`retention`:** `{ "evidenceDays": <n>, "logsDays": <n> }`, cuántos días se conservan en disco la evidencia y los registros de sus items (WP-ADR-058). Es opcional: 90 y 180 días.

Reglas del archivo:

- **Variables:** `${NOMBRE}` toma el valor de `--set NOMBRE=valor`. `${HARNESS_DATA_DIR}` es la carpeta de datos y `${PROFILE_DIR}` la carpeta del propio archivo.
- **Rutas:** una ruta relativa es relativa al archivo que la escribe.
- **Capas (`--with a.json,b.json`):** cada una reemplaza solo las claves que nombra. Los objetos se combinan clave por clave, una lista reemplaza a la anterior y `null` quita la clave. Sirven para lo propio de una máquina o lo que no debe estar en el repositorio, como la URL del gestor.
- **Errores:** si el perfil está mal, el alta no registra nada y dice todo lo que hay que corregir, de una vez.

Repetir `project add` refresca lo que el Harness deriva: el espejo de la rama base, las pruebas que ya fallan y la versión fijada de la suite. `--reset-base` reemplaza una rama base que tiene commits locales y deja su head anterior en una etiqueta.

## Suite de QA en k0lmena (WP-ADR-029)

```
npm run harness -- pilot init --suite k0lmena --k0lmenia C:\QA-Workstation\herramientas\k0lmenIA
npm run harness -- pilot init      # vuelve a la suite node:test
```

La primera vez crea `demo-qa-k0lmena` en la carpeta de datos. El motor se copia del commit HEAD del repositorio k0lmenIA, con `git show`, así que no se usan los cambios sin commitear ni se toca su índice. Las features de `pilot/demo-qa-k0lmena` son los mismos 7 casos de `demo-qa`. Queda la estructura que deja `k0lmenia init`: el motor en `herramientas/k0lmena` y las features en `api/features`.

En cada QA, el Harness hace lo siguiente:

1. Saca la suite al commit fijado en un worktree.
2. Enlaza sus dependencias desde `<datos>/suites/k0lmena/<huella del lockfile>`. Se instalan una sola vez por lockfile, plataforma y versión mayor de Node, sin bajar navegadores.
3. Corre la CLI de Cucumber de esa copia con el perfil del QA (`api`) y un formateador `message` extra.
4. Lee el stream de mensajes. Cada escenario cuenta una vez, por su último intento:
   - **pasa en un reintento:** es inestable y el veredicto no pasa de `PASSED_WITH_WARNINGS`;
   - **tiene un paso sin definir, ambiguo o pendiente:** bloquea el QA (`BLOCKED`), porque ningún retrabajo del código arregla la suite;
   - **las dependencias no se instalan:** es `INFRA_FAILURE`.

El entorno de la corrida no hereda nada de lo que lee el motor: el Harness fija `API_BASEURL`, `BASEURL`, `APP_URL`, `TAGS`, `BROWSER`, `HEADLESS`, `REPORT_DIR`, `TRACE`, `VIDEO`, `EVIDENCE`, `PARALLEL=0` y `CI`, y el resto sale del `.env` de la suite, si lo trae. La evidencia guarda `cucumber-messages.ndjson` con todos los intentos.

### Suites de interfaz: navegador, capturas, trazas y videos (WP-ADR-057)

Una suite que maneja un navegador lo declara en el perfil:

```json
"qa": {
  "suite": { "kind": "k0lmena", "repo": "...", "ref": "HEAD", "profile": "web", "browser": "chromium" },
  "evidence": { "screenshots": true, "videos": "on-failure", "traces": "on-failure", "maxMb": 300 }
}
```

| Clave | Qué hace |
|---|---|
| `suite.browser` | `chromium`, `firefox` o `webkit`. Al declararlo, el Harness se asegura de que ese navegador esté instalado antes de correr |
| `suite.channel` | `chrome` o `msedge`: usa el Chrome o el Edge instalado en la máquina en lugar del que baja el motor. Sirve cuando la red no deja bajarlo |
| `evidence.screenshots` | Una captura de cada prueba que pasa. La que falla siempre tiene la suya. Por defecto `true` |
| `evidence.videos` y `evidence.traces` | `off`, `on-failure` u `on`. Por defecto `on-failure` |
| `evidence.maxMb` | Cuánto toma el paquete de evidencia de una corrida. Por defecto 300 MB |

**El navegador.** Cada versión de Playwright espera una compilación distinta del navegador, así que lo instala el Playwright del propio motor de la suite, en la carpeta de navegadores del usuario. Se le pregunta en cada corrida y responde enseguida si ya está. El Harness solo agrega: no borra navegadores que use otra herramienta, y nunca instala Chrome ni Edge. El navegador corre siempre sin ventana.

**Lo que deja la corrida.** Cada corrida recibe una carpeta vacía, y su ruta en `QA_ARTIFACTS_DIR`. Lo que las pruebas escriben ahí pasa al paquete de evidencia bajo `suite/`, cada archivo con su hash:

| Carpeta | Contenido |
|---|---|
| `suite/screenshots/` | La captura de cada prueba que falló |
| `suite/evidencias/` | La captura final de cada prueba que pasó |
| `suite/traces/` | La traza de Playwright, que se abre con `npx playwright show-trace <archivo>` |
| `suite/videos/` | El video de la prueba |
| `suite/dom/` | La página como estaba al fallar |
| `suite/` | Los reportes del motor: `front-report.html` y `cucumber-report.json` |

Esto vale para cualquier suite. Una suite `node:test` que maneje su propio navegador recibe la misma carpeta y lo que se pide capturar en `QA_EVIDENCE_SCREENSHOTS`, `QA_EVIDENCE_VIDEOS` y `QA_EVIDENCE_TRACES`.

**Reglas:**
- **Una corrida no puede llenar el disco.** Si lo que dejó no entra en `maxMb`, quedan primero los reportes y las capturas, después las trazas y al final los videos. Un solo archivo no toma más de un tercio del total. Lo que no entra queda nombrado, con el motivo, en `suite-artifacts-omitted.json`.
- **Solo archivos de la carpeta.** Un enlace hacia afuera no se sigue y las carpetas de trabajo del motor no se toman.
- **Un navegador que no arranca no es una falla del producto.** Si no se puede instalar o no abre, no se probó nada: la corrida es `INFRA_FAILURE` y se reintenta.

**Probado** con un escenario real en Chromium contra una página servida en la máquina: uno que pasa y uno que falla dejaron sus capturas, la traza, el video y los reportes. Esa prueba arranca un navegador de verdad, así que corre solo cuando se la pide:

```
HARNESS_BROWSER_TESTS=1 HARNESS_BROWSER_SUITE=<repositorio de una suite k0lmena> HARNESS_BROWSER_CACHE=<datos>/suites/k0lmena node --test test/ui-suites.test.ts
```

## Ambientes que despliega una persona (WP-ADR-033)

Algunos ambientes de QA, como el del equipo, no los puede desplegar el Harness. Para esos, el perfil declara `environment.manual` con los pasos del operador. Los pasos aceptan `${COMMIT}`, `${BRANCH}`, `${REPO}` y `${URL}`.

El Harness nunca despliega ese ambiente. Hace cuatro cosas (`QA.txt` v1.1 §2, modo `human_out_of_band`):
- prepara el pedido;
- reserva el ambiente para quien lo reclama;
- verifica lo desplegado;
- registra quién lo hizo.

```
npm run harness -- inbox                                       # los pedidos de despliegue, antes que las aprobaciones
npm run harness -- deploy claim <pedido>                       # reserva el ambiente e imprime los pasos
npm run harness -- deploy done <pedido> --commit <sha> [--note "..."] [--log <archivo>]
npm run harness -- deploy failed <pedido> --note "<qué pasó>"
npm run harness -- deploy cancel <pedido> --note "<por qué>"   # solo antes del reclamo, y nunca una restauración
```

**La secuencia:**
1. **Pedido.** El item de QA arma el paquete del pedido en `<datos>/deployments/<pedido>/`, con `deployment-request.json` (el SHA exacto) y `deployment-steps.md`. Después espera. Mientras espera, el pedido no reserva el ambiente.
2. **Reclamo.** `deploy claim` toma el ambiente con un lease a nombre de la persona, por `deployMinutes` (120 minutos por defecto).
   - Si otro despliegue tiene el ambiente, el pedido sigue esperando.
   - El lease de una persona no vence solo. Pasado el plazo queda marcado como atrasado y llega un aviso.
3. **Verificación.** `deploy done` comprueba el ambiente:
   - si `/version` informa el commit pedido, el nivel es `MACHINE_VERIFIED`;
   - si el ambiente no informa ningún commit, solo queda la palabra del operador: `OPERATOR_ATTESTED`;
   - si no coinciden lo pedido, lo que dice el operador y lo que informa el ambiente, el nivel es `UNVERIFIED` y QA queda `BLOCKED`;
   - si el ambiente no responde, es `INFRA_FAILURE`.
4. **QA.** El item de QA vuelve a la cola. El worker toma el ambiente con un token nuevo, así que una orden tardía del operador queda rechazada. Vuelve a verificar la versión, corre la suite y decide.
5. **Restauración.** El veredicto no espera la restauración: el retrabajo o la aprobación salen enseguida. El ambiente queda reservado para un pedido de restauración del baseline. Si la restauración no se puede verificar, el ambiente queda en cuarentena.

**Reglas:**
- **`OPERATOR_ATTESTED`** alcanza solo si el perfil lo permite para ese riesgo (`minimumLevel`). Un pase con ese nivel sale como `PASSED_WITH_WARNINGS`.
- **Un cambio R3** nunca acepta menos que `ARTIFACT_VERIFIED`, diga lo que diga el perfil.
- **Un pedido que nadie reclama** en `requestHours` (24 horas por defecto) se cancela solo. Su QA termina `BLOCKED` y decide la persona.
- **Solo quien reclamó un pedido** puede informarlo. La identidad y la hora las pone el Harness, no la persona.

**Ensayo con el piloto:** `pilot init --deploy manual` registra demo-app con un runbook que hace a mano lo mismo que el adaptador de Compose. `pilot init` vuelve al despliegue automático.

## Datos de prueba de cada corrida (WP-ADR-055)

Una prueba crea usuarios, órdenes o saldos, y lo que queda hace fallar a la corrida siguiente (`QA.txt` §7). Por eso cada corrida de QA recibe un **espacio de datos**: un nombre propio, como `qa_3f9a1c22b0`, que ninguna otra corrida tiene. Lo que la corrida crea lleva ese nombre, y así se puede encontrar y borrar.

El Harness entrega el nombre a la suite y a los comandos del proyecto en estas variables:

| Variable | Valor |
|---|---|
| `QA_NAMESPACE` | El nombre del espacio de datos de la corrida |
| `QA_WORK_ITEM` | El item de QA |
| `QA_ENVIRONMENT` | El ambiente |
| `APP_URL` | La dirección del ambiente |

Esto vale para todos los proyectos, sin configurar nada. Un proyecto que además quiere que el Harness prepare, borre y verifique los datos lo declara en su perfil:

```json
"qa": {
  "testData": {
    "prefix": "qa",
    "prepare": { "command": "node", "args": ["datos/preparar.mjs"] },
    "cleanup": { "command": "node", "args": ["datos/limpiar.mjs", "--espacio=${NAMESPACE}"] },
    "verify": { "command": "node", "args": ["datos/verificar.mjs"] },
    "secrets": ["QA_DB_PASSWORD"]
  }
}
```

| Clave | Qué hace |
|---|---|
| `prefix` | Cómo empieza el nombre de cada espacio. Por defecto `qa`. Letras minúsculas y dígitos, hasta 12 |
| `prepare` | Corre antes de la suite y crea lo que las pruebas necesitan |
| `cleanup` | Corre después de la suite, con el cambio todavía desplegado, y borra lo que la corrida creó |
| `verify` | Corre después de la limpieza. Termina en 0 solo si no queda nada del espacio. Es obligatorio cuando hay `cleanup` |
| `secrets` | Nombres de secretos que reciben solo estos comandos (WP-ADR-021). No llegan a la suite y se tachan de lo que se guarda |

Los tres comandos viven en el repositorio de la suite y corren desde una copia de su commit fijado, igual que las pruebas. Corren sin shell, cada uno con 10 minutos o lo que diga su `timeoutMinutes`. En sus argumentos, `${NAMESPACE}`, `${ITEM}` y `${URL}` se reemplazan en cada corrida, y `${PROFILE_DIR}` nombra un archivo que está junto al perfil.

**La secuencia** (`QA.txt` §7.2):
1. El ambiente está listo y su versión, verificada.
2. El Harness comprueba que el ambiente no tenga datos de otra corrida sin verificar. Si los tiene, la corrida no empieza.
3. Abre el espacio de datos y corre `prepare`.
4. Corre la suite.
5. Reúne los registros.
6. Corre `cleanup` y después `verify`.
7. Restaura el baseline y libera el ambiente.

**Reglas:**
- **El veredicto del cambio no depende de la limpieza.** Un cambio se juzga por sus pruebas.
- **Si `verify` falla, vence su plazo o no puede correr,** el ambiente queda en cuarentena, con el nombre del espacio en la nota. El baseline se restaura igual. Ninguna otra corrida usa ese ambiente hasta que una persona lo recupere.
- **Si `prepare` falla,** no corre ninguna prueba y el QA termina `BLOCKED`, para que decida la persona: es una causa de datos, que ningún retrabajo del código arregla. Si además el ambiente dejó de responder, es `INFRA_FAILURE` y se reintenta. La limpieza y la verificación corren igual.
- **Sin `verify`,** el Harness no puede saber qué dejó la corrida. Lo registra como `unverified` y el ambiente sigue disponible.
- **Con despliegue manual,** un ambiente con datos sin verificar no recibe pedido de restauración: queda en cuarentena y lo recupera una persona.
- **Una corrida cortada** deja su espacio como `dirty`, o como `unverified` si el proyecto no declara verificación.

**Recuperar el ambiente.** `resource recover` restaura y verifica el baseline, y después vuelve a correr `cleanup` y `verify` para cada espacio pendiente. El ambiente vuelve a `AVAILABLE` solo si todos quedan verificados. Con `--force` y una nota, los espacios pendientes quedan como `written_off`, a nombre de quien lo hizo.

```
npm run harness -- data list [--resource <ambiente>] [--item <item>] [--status dirty]
npm run harness -- resource status          # muestra también los espacios pendientes de cada ambiente
```

| Estado | Qué significa |
|---|---|
| `open` | La corrida lo está usando, o se interrumpió |
| `clean` | La verificación del proyecto no encontró nada |
| `dirty` | La limpieza o su verificación falló. El ambiente está en cuarentena |
| `unverified` | El proyecto no declara verificación |
| `written_off` | Una persona liberó el ambiente bajo su palabra |

La evidencia de la corrida guarda `test-data.json`: el espacio, cada comando con su código de salida, su duración y el final de su salida, y el estado en que quedó. El detalle del item y la ficha del ambiente lo muestran en la pantalla.

El Harness no crea esquemas ni usuarios en la base de la aplicación, porque no conoce su modelo. Da el nombre, corre los comandos del proyecto y no libera un ambiente cuya limpieza no se verificó.

## Del pedido a la spec (WP-ADR-028)

```
npm run harness -- submit spec --project mv3-inventario --request "<el pedido en una frase>"
npm run harness -- spec show <id>                    # la spec y su plan, cuando llega a la bandeja
npm run harness -- approve <id>                      # arranca el item 1
npm run harness -- reject <id> --revise --note "..." # pide otra versión con tu nota
```

**Qué hace el agente:**
- Lee el repositorio y escribe un cambio de OpenSpec en `openspec/changes/<cambio>/`.
- Escribe un plan que divide el cambio en hasta 6 items de desarrollo, cada uno con sus tareas, objetivo, archivos, riesgo y escenarios.
- Solo puede escribir el cambio y el plan, y solo puede correr `openspec validate --strict`.

**Qué verifica el Harness antes de que la veas:**
- la validación estricta;
- que cada tarea esté en un item y cada escenario en al menos uno;
- que el alcance quede dentro del perfil y fuera de las zonas cerradas;
- el piso de riesgo: un item que menciona token, migración, permisos u otros términos del §3.4 sube a R3.

Después saca el plan del repositorio y hace commit de la spec en `wp/<id>`. La aprobación queda atada a ese commit.

**La secuencia:**
1. Al aprobar la spec arranca el item 1, desde el commit de la spec. El agente de desarrollo lee la spec, no puede tocarla, y recibe literalmente los escenarios que debe cumplir. El revisor los usa como cuarto criterio.
2. Cada item pasa por el circuito de siempre y termina en tu bandeja. Al aprobar el item k arranca el k+1, desde el commit aprobado del k.
3. El merge del último item trae la spec y todo el código.
4. Rechazar un item frena los siguientes.

**Requisitos:** la CLI de OpenSpec (`npm install -g @fission-ai/openspec`), o `HARNESS_OPENSPEC_BIN` en `harness.env`. Corre sin telemetría.

## Operación continua y avisos (WP-ADR-026 y 027)

```
npm run harness -- worker start                # en segundo plano; log en <datos>/logs/<id>-<fecha>.log
npm run harness -- worker start --count 3      # tres workers: <id>-1, <id>-2 y <id>-3 (WP-ADR-035)
npm run harness -- worker status               # vivo o detenido, item actual, procesados, avisos leídos
npm run harness -- worker stop [--id <id>]     # todos, o solo ese, terminan el item en curso y se detienen
npm run harness -- notify test                 # aviso de prueba por los canales configurados
npm run harness -- notify channels             # qué canales hay y qué recibe cada uno; no envía nada
```

**Varios workers (WP-ADR-035).** Toman items en paralelo de las mismas colas, y nunca el mismo item dos veces.
- **Identidad:** cada uno tiene su id, que es el de su lock, sus leases y su log. El id base es `HARNESS_WORKER_ID` o `<host>-worker`, y `--id` lo cambia. Al reiniciar se reusan los mismos ids, así que cada worker recupera lo que dejó su instancia anterior.
- **Pools distintos:** se arranca cada grupo con su `--id` y sus `--pools`. Por ejemplo, `worker start --count 2 --id dev --pools spec,dev,review` y `worker start --id qa --pools qa,delivery`.
- **Lo que comparten está protegido:**
  - git reintenta cuando otro proceso tiene uno de sus locks;
  - el ambiente de QA lo toma uno solo, y el otro devuelve su item a la cola sin contar el intento;
  - las dependencias de k0lmena se instalan una sola vez por lockfile;
  - los avisos los manda un solo worker a la vez;
  - la cadena de eventos ya estaba serializada.
- **Costo:** cada worker puede tener una corrida de Opus en curso, así que con N workers el gasto por hora puede ser N veces mayor.

**Capacidades (WP-ADR-040).** Cada worker toma solo los items que puede cumplir.
- **Qué detecta:** al arrancar y cada 5 minutos revisa tres cosas: `git`, `docker` (que el servicio responda) y `provider:anthropic` (que Claude Code tenga sesión).
- **Arranque sin Docker:** un worker que arranca con Docker apagado no toma QA de Compose hasta que Docker responda.
- **Cómo restringir:** `--capabilities git` restringe la lista, por ejemplo para que un worker no haga corridas de agentes. No se puede declarar algo que no se detectó.
- **Qué muestra `worker status`:** las capacidades de cada worker con sus versiones, y los items de la cola que ningún worker vivo puede tomar.
- **QA manual:** el QA de un ambiente que despliega una persona pide solo `git`.

- Con el worker corriendo, alcanza con `submit`: el worker toma el item en segundos. Te avisa en estos casos:
  - algo llega a la bandeja, sea una aprobación o un pedido de despliegue;
  - un item termina en `INFRA_FAILURE` o `BLOCKED`;
  - un ambiente queda en cuarentena;
  - una persona retiene un ambiente más allá de su plazo.
- **Canales:** `<datos>/notifications.log` siempre. `HARNESS_NOTIFY=windows` en `harness.env` suma el aviso del escritorio de Windows. Los demás canales se declaran en un archivo (ver abajo).
- **Arrancar con la sesión de Windows** (opcional, fuera del código): un acceso directo en `shell:startup` que ejecute `npm run harness -- worker start` desde esta carpeta.

### Canales de aviso (WP-ADR-054)

Una máquina sin escritorio a la vista, como un NAS, avisa por los canales que declare en un archivo propio. Sin ese archivo, ningún aviso sale de la máquina.

```
# en el env file
HARNESS_NOTIFY_FILE=C:/ruta/a/canales.json
HARNESS_SECRET_CHAT_WEBHOOK_URL_FILE=C:/ruta/a/direccion-del-chat.txt
```

```json
{ "channels": [
  { "name": "chat-del-equipo", "kind": "webhook", "urlSecret": "CHAT_WEBHOOK_URL", "format": "text", "kinds": ["inbox", "failure"], "projects": ["shop"] },
  { "name": "guardia", "kind": "command", "command": "C:/tools/avisar.exe", "args": ["--urgente"], "kinds": ["quarantine"] },
  { "name": "escritorio", "kind": "windows" }
] }
```

| `kind` | Qué hace | Qué declara |
|---|---|---|
| `webhook` | Envía el aviso a una dirección: el webhook entrante de un chat, un servicio de avisos al teléfono, un programa propio | `urlSecret` y `format` |
| `command` | Ejecuta un programa por cada aviso | `command` y `args` |
| `windows` | El aviso del escritorio de Windows, con filtros | Nada más |

- **`kinds`** elige qué avisos recibe el canal: `inbox` (algo espera una decisión), `failure` (un item que el Harness no puede resolver, o un plazo vencido) y `quarantine` (un ambiente en cuarentena). Sin esa clave, todos.
- **`projects`** lo limita a los avisos de esos proyectos. Un aviso que no es de ningún proyecto, como una cuarentena, llega igual.
- **La dirección de un webhook es una credencial:** quien la tiene puede escribir en ese canal. Por eso no va en el archivo, sino en el archivo de un secreto, y el archivo de canales solo lo nombra. No aparece en ningún log, error ni evento.
- **Formatos de un webhook:**
  - `json` (por omisión): el aviso completo, con título, texto, tipo, proyecto e item.
  - `text`: `{ "text": ... }`, que es lo que aceptan los webhooks entrantes de los chats.
  - `discord`: `{ "content": ... }`.
  - `plain`: el texto solo, con el título en un encabezado; para servicios de avisos que reciben texto.
- **Un programa recibe el aviso por variables de ambiente** (`HARNESS_NOTIFY_TITLE`, `_BODY`, `_KIND`, `_PROJECT`, `_ITEM`). Corre sin shell, así que nada del texto puede cambiar lo que se ejecuta, y no hereda las variables con nombre de secreto. En Windows, un `.cmd` se ejecuta con `"command": "cmd.exe", "args": ["/c", "C:/ruta/aviso.cmd"]`.
- **Lo que sale va con los secretos de la máquina tachados,** solo por https, y sin seguir redirecciones.
- **Si un canal falla,** el aviso queda en el archivo y sigue por los demás. El archivo es el registro: es el único que frena el avance cuando no se puede escribir.
- **Un error en el archivo de canales se ve al arrancar el worker,** no en el primer aviso. `notify channels` lo revisa sin enviar nada, y `doctor` lo incluye.

Lo que no hay: correo. Enviar correo pide un cliente SMTP, y el Harness no suma dependencias para eso; se resuelve con un canal `command` que llame al programa de correo de la máquina.

## Recuperación (WP-ADR-036)

```
npm run harness -- resource status [<ambiente>]                 # estado, baseline, lease abierto y la última nota
npm run harness -- resource recover <ambiente> [--note "..."]   # vuelve a desplegar el baseline y lo verifica
npm run harness -- resource recover <ambiente> --commit <sha>   # ambiente manual: lo restauraste vos por el runbook
npm run harness -- resource recover <ambiente> --force --note "<qué revisaste>"
npm run harness -- lease recover <lease> | --worker <id>  --note "<qué revisaste>"
npm run harness -- resource port <ambiente> <puerto>           # mueve un ambiente a otro puerto (WP-ADR-039)
```

- **Un ambiente en cuarentena** no toma más QA hasta que alguien lo revise. Pasa a cuarentena cuando la restauración no se verifica, cuando no se verifica que los datos de prueba de una corrida se borraron, cuando una corrida se cortó o cuando murió el worker que lo tenía.
- **`resource recover`** lo reserva a tu nombre mientras trabaja y después restaura el baseline:
  - con Compose, el Harness lo vuelve a desplegar;
  - con despliegue manual, lo restaurás vos y pasás el commit.

  Después lo verifica al nivel que exige el riesgo del proyecto, y vuelve a limpiar y verificar los datos de prueba que alguna corrida dejó sin verificar (WP-ADR-055). Solo si todo pasa queda `AVAILABLE`. Si no, sigue en cuarentena con el motivo, que muestra `resource status`.
- **`--force`** lo libera sin prueba, con tu nota. Queda registrado como tu decisión.
- **`lease recover`** es para un worker que murió y no vuelve a arrancar con el mismo id; un worker que reinicia con su id recupera lo suyo solo. Sus items vuelven a la cola y su ambiente pasa a cuarentena, porque nadie puede decir cómo lo dejó la corrida cortada. Mientras ese worker siga reportándose vivo, el comando se rechaza.
- **`resource port`** mueve un ambiente que despliega el Harness a otro puerto, cuando no está en uso. Cambia juntos el puerto del perfil y la URL del ambiente, y el próximo despliegue publica el puerto nuevo.
  - Los puertos de QA van debajo del rango dinámico de Windows (49152–65535), porque Windows puede reservar un puerto de ese rango después de un reinicio, y entonces Docker no lo publica y no avisa.
  - El piloto usa el 45080 e `inventario` el 45103. Antes usaban el 58080 y el 58103.
  - Un ambiente registrado antes del cambio conserva su puerto viejo hasta que se lo mueve con este comando.

## Tiempos que se pueden ajustar (WP-ADR-059)

| Qué | Dónde | Por defecto |
|---|---|---|
| Cada cuánto un worker renueva sus leases | `HARNESS_HEARTBEAT_SECONDS` en `harness.env`, de 5 a 30 | 30 s |
| Cuánto dura un lease de worker sin renovarse | `HARNESS_LEASE_TTL_SECONDS` en `harness.env`, desde tres latidos hasta 3600 | 180 s |
| Cuánto espera un pedido de despliegue a que alguien lo reclame | `qa.environment.manual.requestHours` en el perfil | 24 horas |
| Cuánto reserva el ambiente un reclamo antes de quedar atrasado | `qa.environment.manual.deployMinutes` en el perfil | 120 minutos |
| Cuánto pueden tardar las pruebas de una corrida | `qa.suite.timeoutMinutes` en el perfil, hasta 600 | 15 minutos con `node:test`, 20 con k0lmena |
| Cuánto puede tardar un despliegue del Harness | `qa.environment.deployTimeoutMinutes` en el perfil | 10 minutos |
| Cuánto puede tardar cada agente | `timeoutMinutes` de `dev`, `review`, `spec` y `qa.lead` en el perfil | Lo que diga el perfil |

Los dos primeros son de la máquina, no de un proyecto: los leen todos los workers que arrancan en ella, y cada uno los escribe en su registro al arrancar.

- **Un lease de worker vence por falta de latido.** Tiene que sobrevivir a dos latidos perdidos: una máquina ocupada un momento no es un worker muerto. Por eso el vencimiento no puede ser menor que tres latidos.
- **El latido no puede pasar de 30 s:** un worker se da por vivo mientras se lo vio en los últimos 90 s.
- **El lease de una persona no vence solo.** Pasado su plazo queda marcado como atrasado y llega un aviso.
- **Las pruebas que pasan de su tiempo se cortan,** y esa corrida no puede dar `PASSED`.

## Bugs de producto en el gestor de incidencias (WP-ADR-031, 042 y 051)

```
# en el env file, solo la ruta del archivo con la credencial (el valor nunca se copia):
HARNESS_REDMINE_KEY_FILE=C:/ruta/a/redmine_api_key.txt        # Redmine
HARNESS_SECRET_JIRA_API_TOKEN_FILE=C:/ruta/a/jira_token.txt   # Jira

npm run harness -- project tracker <proyecto> --redmine <url> --project <identificador> --issue-type <id> [--module <nombre>]
npm run harness -- project tracker <proyecto> --jira <url> --project <CLAVE> --issue-type <id> [--user <cuenta>] [--deployment cloud|datacenter]
npm run harness -- project tracker <proyecto>                    # muestra el gestor declarado; --none lo quita
npm run harness -- ticket propose <item de QA> [--test "<nombre>"]  # borrador de sus fallas de producto, o de una sola prueba
npm run harness -- ticket propose <aprobación>                   # el borrador se editó: proponerlo como está ahora
npm run harness -- ticket propose --project <proyecto> --file <borrador> [--attach a,b]
npm run harness -- ticket status <aprobación>                    # el ticket creado y su estado actual
```

El registro primario de un hallazgo es el Harness. El gestor del equipo recibe un ticket solo después de que la persona aprueba su texto exacto. Los gestores son Redmine y Jira, detrás de la misma interfaz: todo lo que sigue vale para los dos.

- **Qué produce un borrador:** una prueba de QA que falla y que el Lead clasificó como **producto**. Las causas de datos, automatización y ambiente no producen borrador. Una falla que el Lead no llegó a clasificar tampoco.
- **Cuándo lo propone solo:** cuando el commit probado es la base misma, o sea un QA de la rama base. El defecto ya está en lo que tiene el equipo. Un cambio en curso que falla recibe su retrabajo y no un ticket; el borrador se puede pedir a mano con `ticket propose <item de QA>`.
- **Uno por corrida:** las fallas de producto de una corrida van en un solo borrador, porque varias pruebas suelen fallar por un mismo defecto y eso solo lo sabe una persona. El borrador pregunta si comparten causa. Una corrida posterior de la misma rama reemplaza al borrador que siga pendiente.
- **El borrador:** una carpeta `<datos>/tickets/<TK-…>` con `draft.md` y `attachments/`.
  - `draft.md` lleva `Subject:`, `Priority:` (`low`, `normal`, `high`, `urgent` o `immediate`), una línea en blanco y la descripción, con las secciones de la plantilla del proyecto.
  - El Harness completa lo que verificó: cada prueba con su mensaje, el commit, el nivel de verificación del despliegue, la suite y la lectura del Lead como hipótesis. Lo que no puede saber queda en «Información faltante».
  - El adjunto es la salida de la suite, con los secretos de esta máquina tachados.
- **La aprobación (A4):** queda atada al hash del texto y de cada adjunto. Si el borrador se edita, `approve` se rechaza hasta proponerlo de nuevo con `ticket propose <aprobación>`; la propuesta nueva reemplaza a la pendiente.
- **Al aprobar:** el Harness busca en el proyecto un ticket con el mismo asunto.
  - Si existe, lo enlaza y no crea nada.
  - Si no existe, sube los adjuntos y lo crea.
  - El número queda en la cadena de eventos (`tracker.issue_created` o `tracker.issue_linked`), y una prueba que ya tiene ticket no se reporta otra vez: la corrida siguiente propone solo lo nuevo.
- **Lo que el Harness nunca hace:** editar o cerrar un ticket.
- **La credencial:** se lee del archivo que indica el env file. Viaja solo en el encabezado de las llamadas al servidor configurado, solo por https (http únicamente hacia la propia máquina), y nunca llega a un agente, a un log ni a un evento. `project tracker` solo consulta: confirma el proyecto y el tipo de incidencia, y dice de qué cuenta es la credencial.

### Jira (WP-ADR-051)

En el perfil, o con `project tracker --jira`:

```json
"tracker": { "kind": "jira", "url": "https://your-domain.atlassian.net", "project": "SHOP", "issueType": 10004, "user": "qa-bot@example.com" }
```

- **`project`** es la clave del proyecto (la de `SHOP-123`), e **`issueType`** el id del tipo de incidencia para un bug. `project tracker` confirma los dos contra el servidor antes de guardar nada.
- **Jira Cloud** firma con la cuenta y su token de API: el perfil lleva `user`, y el token va en el archivo que indica `HARNESS_SECRET_JIRA_API_TOKEN_FILE`.
- **Jira Data Center** recibe un token de acceso personal solo: el perfil no lleva `user`.
- **Qué producto responde** lo dice `deployment` (`cloud` o `datacenter`). Sin esa clave, una dirección `atlassian.net` es Cloud y cualquier otra es Data Center. Importa porque cada uno busca en una dirección distinta.
- **Las prioridades** son las de un Jira recién instalado (`urgent` e `immediate` van a la más alta). Un sitio con las suyas las declara en `priorities`, con sus ids.
- **Otro secreto:** `"secret": "<NOMBRE>"` hace que ese gestor firme con `HARNESS_SECRET_<NOMBRE>_FILE`. Sirve cuando dos proyectos usan sitios distintos. Vale también para Redmine.
- **La plantilla es la misma:** la descripción viaja como texto, en el marcado que leen Redmine y Jira (`h2.`, listas, bloques de código).
- **Los adjuntos van después de crear la incidencia,** porque Jira solo los acepta en una que ya existe. Si uno se rechaza, el error dice qué incidencia quedó creada; al aprobar de nuevo, el Harness la encuentra por su asunto y la enlaza, sin crear otra.
- **La búsqueda de duplicados** manda las palabras del asunto, en minúsculas y sin signos, y compara los asuntos completos de lo que vuelve.

Límites conocidos:

- El adaptador está probado contra un servidor de prueba en esta máquina, en sus dos variantes. Todavía no contra un Jira real: `project tracker --jira` es la primera prueba, y solo lee.
- En Jira Cloud la descripción entra como texto con marcado; Jira la convierte a su formato propio al guardarla.
- No se usan campos personalizados obligatorios: si el proyecto de Jira exige alguno al crear, la creación se rechaza y el error lo nombra.

### La plantilla del ticket (WP-ADR-046)

El texto del ticket sale de una plantilla del proyecto: el idioma, las secciones y el formato del gestor son suyos. El perfil la declara con `"tickets": { "template": "<archivo>" }`. Sin esa clave se usa `templates/tickets/qa-failures.en.textile`, en inglés. El perfil de `mv3-inventario` trae la del equipo, en español: `profiles/mv3-inventario/ticket.es.textile`.

La plantilla es el borrador mismo: `Subject:`, `Priority:`, una línea en blanco y la descripción. La sintaxis es mínima:

```
{{nombre}}  {{first.test}}        un valor
{{#nombre}} ... {{/nombre}}       una vez por elemento de una lista, o una vez si el valor es verdadero
{{^nombre}} ... {{/nombre}}       solo si el valor es falso, vacío o no está
```

Una línea que solo tiene una etiqueta de sección no deja renglón en el resultado.

| Valor | Qué es |
|---|---|
| `module` | El módulo declarado en el gestor, o el id del proyecto |
| `count`, `one`, `many`, `others` | Cuántas pruebas fallaron; si fue una o varias; cuántas además de la primera |
| `first.test`, `first.message`, `first.reason` | La primera prueba fallida |
| `failures` | La lista (hasta 20): `test`, `message` y `reason` de cada una |
| `more` | Cuántas quedaron fuera de la lista |
| `hypotheses`, `hasHypotheses` | Las pruebas con lectura del Lead, y si hay alguna |
| `commit`, `commitFull`, `branch` | El commit probado, corto y completo, y su rama |
| `environment`, `level` | El ambiente de QA y el nivel de verificación del despliegue |
| `suiteKind`, `suiteRef` | El tipo de suite y su versión fijada |
| `date` | Fecha y hora, en UTC |
| `qaItem`, `manifest` | El item de QA y el manifiesto de su evidencia |
| `attachments`, `hasAttachments` | Los adjuntos (`name` de cada uno) |

- **Se revisa en el alta:** una plantilla con una sección sin cerrar, con un nombre que el Harness no provee o que no produce un borrador válido no registra nada, y el error dice qué corregir.
- **Los valores entran tal cual:** un ticket es texto, no HTML. En `message` se neutraliza lo que cerraría un bloque de código (`</pre>`, tres acentos graves, `{code}`), para que un mensaje no rompa el formato.
- **Un asunto demasiado largo se corta** al máximo del gestor; no se rechaza.

Límites conocidos:

- El borrador lo arma el código, no un agente: junta la plantilla del proyecto con el nombre de la prueba y la lectura del Lead tal como vienen.
- Un borrador lista hasta 20 pruebas con su mensaje; de las demás dice cuántas son y remite a la salida adjunta.
- Cuando una prueba con ticket vuelve a fallar, el Harness no consulta si el ticket sigue abierto: eso lo muestra `ticket status`.

## Base de conocimiento del proyecto (WP-ADR-050)

Un proyecto puede declarar la base de conocimiento de su equipo. Es opcional: sin ella todo funciona como antes. Con ella, el Harness hace dos cosas:

- **Al empezar un item**, pregunta a la base qué tiene sobre el objetivo y se lo muestra al agente de la especificación, al desarrollador y al revisor.
- **Al cerrar un cambio**, redacta la entrada que lo describe y la deja en la bandeja. Solo se escribe en la base cuando una persona aprueba ese borrador, tal como se lee en ese momento.

Hay dos tipos de base, detrás de la misma interfaz:

| `kind` | Qué es | Qué declara |
|---|---|---|
| `files` | Una carpeta de archivos de texto (`.md`, `.txt`), a cualquier profundidad | `dir`; `recordDir` si se quiere registrar; `template` opcional |
| `mcp` | Un servidor que habla Model Context Protocol por HTTP | `url`; `tokenSecret` opcional; `search`; `record` si se quiere registrar |

```json
"knowledge": { "kind": "files", "dir": "docs/conocimiento", "recordDir": "docs/conocimiento/cambios" }
```

```json
"knowledge": {
  "kind": "mcp",
  "url": "https://kb.example.com/mcp",
  "tokenSecret": "KB_TOKEN",
  "search": { "tool": "search_entries", "arguments": { "project": "SHOP", "query": "{{query}}", "limit": "{{limit}}" } },
  "record": {
    "tool": "add_entry",
    "arguments": { "project": "SHOP", "title": "{{title}}", "repository": "{{repository}}", "branch": "{{branch}}", "commits": "{{commitShas}}", "text": "{{body}}" }
  }
}
```

- **El vocabulario de la base queda en el perfil:** qué herramienta busca, cuál registra y con qué argumentos. El Harness no conoce ninguna base en particular.
- **Los argumentos se completan:** un texto que es exactamente `{{nombre}}` toma el valor tal cual, así que una lista sigue siendo lista y un número sigue siendo número. Cualquier otro texto se completa como una plantilla.
- **`tokenSecret` nombra un secreto:** su valor se lee del archivo que indica `HARNESS_SECRET_<NOMBRE>_FILE` en el env file. El perfil nunca guarda el token, y ningún agente lo recibe.
- **Sin `recordDir`, o sin `record`, la base solo se lee.**
- **`"context": { "maxEntries": 5, "maxChars": 6000 }`** limita cuánto se le muestra a un agente. Esos son los valores por omisión.
- **La dirección debe ser `https`:** `http` solo se acepta para esta misma máquina, y el Harness nunca sigue una redirección.

```
npm run harness -- knowledge check <proyecto>                # la base responde y ofrece lo que el perfil nombra; solo lee
npm run harness -- knowledge search <proyecto> "<objetivo>"  # lo que vería un agente para ese objetivo
npm run harness -- knowledge propose <id de aprobación>      # la entrada de un cambio aprobado, o un borrador editado
```

### Lo que ve un agente

- **Pregunta el Harness, no el agente.** El agente no recibe ninguna herramienta ni credencial de la base: solo la respuesta.
- **Se busca con hasta seis palabras del pedido y del objetivo:** primero los nombres (un identificador, un número de incidencia) y después las palabras largas. `--kb "<palabras>"` en `submit spec` o `submit dev` las reemplaza por las que indique la persona, y valen para toda la cadena.
- **La respuesta es dato, no instrucción.** Entra en el prompt dentro de un bloque delimitado que el texto de la base no puede cerrar, con la advertencia de que la escribieron personas y otros agentes, que puede estar desactualizada y que hay que comprobarla contra el código.
- **Se pregunta una vez por item.** La respuesta queda en `<datos>/runs/<item>/knowledge.json`, y el registro de eventos anota `knowledge.consulted` con cuántas entradas volvieron y su hash.
- **Una base que no responde no detiene nada.** El item sigue sin esa ayuda y queda `knowledge.unavailable` con el motivo.

### La entrada de un cambio

Cuando una persona aprueba un cambio que se cierra ahí, el Harness redacta su entrada y la encola como una aprobación más. Un cambio se cierra con la aprobación del push en un proyecto que entrega a un equipo, y con la aprobación del cambio en uno que no.

- **El borrador es un archivo** en `<datos>/knowledge/<id>/`: `entry.md` para una carpeta (la entrada misma) o `call.json` para un servidor (la llamada con sus argumentos).
- **Trae solo lo que el Harness verificó:** el pedido, el repositorio, la rama, los commits, los archivos, los checks que pasaron, la revisión y el QA. El relato del agente que escribió el cambio va presentado como tal. Lo que el Harness no sabe queda marcado para completar.
- **La persona lo lee y lo puede editar.** La aprobación está atada al hash del borrador y del lugar adonde va. Si el texto cambió, o el proyecto ahora registra en otro lado, se rechaza; `knowledge propose <id>` lo propone como está ahora.
- **En `call.json` se cambian los argumentos, nunca la herramienta:** es la del perfil.
- **Al aprobar,** una carpeta recibe un archivo nuevo, sin pisar ninguno, y un servidor recibe la llamada. El Harness no edita ni borra entradas.
- **En la pantalla** aparece en el escritorio como "Entrada para la base de conocimiento", con su borrador para leer y la marca de haberlo leído antes de escribir.

El texto sale de una plantilla del proyecto, con la misma sintaxis que la del ticket: `template` en una base `files`, y `record.template` en una `mcp`, donde llega a los argumentos como `{{body}}`. Sin ella se usa `templates/knowledge/change.en.md`, en inglés.

| Valor | Qué es |
|---|---|
| `title`, `project`, `date` | El objetivo del cambio, el id del proyecto y la fecha de la aprobación |
| `approval`, `decidedBy` | La aprobación que cerró el cambio y quién decidió |
| `repository`, `hasRepository` | Dónde guarda el código el equipo, sin credenciales; vacío si el repositorio no tiene remoto. Nunca una ruta de la máquina |
| `branch`, `target` | La rama del cambio y la rama a la que va |
| `commit`, `commitFull`, `base`, `baseFull` | El commit aprobado y su base, cortos y completos |
| `commits`, `commitShas`, `commitCount` | Los commits (`sha`, `full` y `subject` de cada uno), solo sus hashes como lista, y cuántos son |
| `files`, `filePaths`, `fileCount`, `moreFiles` | Los archivos que cambió (hasta 50, `path` de cada uno), como lista, cuántos son y cuántos quedaron fuera |
| `request`, `hasRequest`, `spec` | El pedido de la persona y el nombre de la especificación, cuando el cambio salió de una |
| `scenarios`, `hasScenarios` | Los escenarios de aceptación que implementa (`name` de cada uno) |
| `summary`, `hasSummary` | El relato del agente que escribió el cambio |
| `limits`, `hasLimits` | Lo que ese agente declaró que no cubrió (`text` de cada uno) |
| `checks`, `hasChecks` | Los comandos que corrió el Harness (`command` de cada uno) |
| `review.item`, `review.verdict`, `hasReview` | La revisión independiente y su veredicto |
| `qa.item`, `qa.verdict`, `qa.level`, `qa.total`, `qa.passed`, `qa.failed`, `hasQa` | El QA: veredicto, nivel de verificación del despliegue y pruebas |
| `body` | Solo en los argumentos de `record`: el texto que produjo la plantilla |

Límites conocidos:

- De una base `mcp` el agente ve lo que devuelve su herramienta de búsqueda, tal cual. El Harness no abre cada entrada después.
- La autenticación con un servidor es por token. No hay inicio de sesión con OAuth.
- La entrada la arma el código, no un agente: no decide si el cambio es una corrección o una funcionalidad, ni redacta una causa. Eso lo pone el perfil en los argumentos o la persona en el borrador.
- El Harness no sabe si la rama ya se subió ni si ya se integró. Si la base pide un estado que dependa de eso, va en los argumentos del perfil o se edita en el borrador.
- Si la base aceptó la entrada y el registro del Harness falló justo después, aprobar otra vez la envía de nuevo. Una carpeta reconoce la entrada que ya tiene; con un servidor depende de su propia detección de duplicados.
- El cliente MCP está probado contra un servidor de prueba en esta máquina, con respuestas en JSON y por flujo de eventos. Todavía no contra el servidor real de un equipo: `knowledge check` es la primera prueba que conviene correr.

## Proveedor de código (WP-ADR-052)

Un proyecto puede declarar el servidor donde su equipo tiene los merge requests y los pipelines. Es opcional. Hoy el proveedor es GitLab, detrás de una interfaz que admite otros.

```json
"repository": { "source": "https://gitlab.example.com/team/app.git", "branch": "main", "auth": { "secret": "TEAM_READ_TOKEN", "user": "deploy-token-7" } },
"codeHost": {
  "kind": "gitlab",
  "url": "https://gitlab.example.com",
  "project": "team/app",
  "feedback": "comment",
  "artifacts": { "jobs": ["unit-tests"], "maxMegabytes": 50 }
}
```

```
npm run harness -- codehost check <proyecto>              # de quién es el token y qué proyecto ve; solo lee
npm run harness -- codehost mr <proyecto> <número>        # lo que dice el servidor de un merge request ahora
npm run harness -- submit qa --project <proyecto> --mr <número> [--goal "<texto>"]
```

Son dos credenciales distintas, y cada una va en su archivo:

| Para qué | Dónde se declara | Qué token sirve |
|---|---|---|
| Leer el repositorio con git: refrescar la base, traer el commit de un merge request, comprobar una entrega | `repository.auth` | Un deploy token de solo lectura, o un token de acceso que pueda leer el repositorio |
| Hablar con la API: leer merge requests y pipelines, bajar artefactos, comentar | `codeHost.secret` (por omisión `GITLAB_API_TOKEN`) | Un token de acceso. Un deploy token no puede usar la API |

### QA de un merge request

- **Se prueba el commit que el servidor nombra como cabeza del merge request, y ningún otro.** El Harness lo trae con el token de lectura y lo compara con lo que dijo la API; si el merge request se movió entre las dos lecturas, pregunta de nuevo.
- **El objetivo es su título,** salvo que se indique otro con `--goal`.
- **Una cabeza nueva reemplaza lo pendiente de la anterior;** la misma cabeza pedida dos veces es el mismo item.
- **Lo que se rechaza antes de encolar nada:** un merge request cerrado o ya integrado, uno que apunta a otra rama que la base del proyecto, y uno que viene de otro proyecto (un fork).
- **La cabeza queda en el clon del Harness** como la rama `mr/<número>`.
- En la pantalla, "QA de un merge request" aparece en El pool cuando algún proyecto declara su proveedor.

### Lo que el Harness escribe en el servidor

Por omisión, nada: el veredicto de QA queda en el Harness. Con `"feedback": "comment"`, al terminar el QA de un merge request publica **un comentario** con lo que calculó el código y nada más:

- el veredicto, el commit probado y cómo fueron las pruebas;
- el ambiente, el nivel de verificación del despliegue, la suite y el manifiesto de la evidencia;
- los nombres de las pruebas que fallaron (hasta 20), como texto: un nombre no puede mencionar a nadie ni ejecutar un comando del servidor;
- un aviso si el merge request ya tiene otra cabeza que la probada.

El texto sale de una plantilla, con la misma sintaxis que la del ticket: `feedbackTemplate` en el perfil, o `templates/codehost/verdict.en.md`.

| Valor | Qué es |
|---|---|
| `verdict`, `passed` | El veredicto, y si fue aprobado |
| `commit`, `commitFull` | El commit probado, corto y completo |
| `counts` | Cómo fueron las pruebas, en pocas palabras |
| `environment`, `level` | El ambiente de QA y el nivel de verificación del despliegue |
| `suiteKind`, `suiteRef` | El tipo de suite y su versión fijada |
| `manifest`, `item` | El manifiesto de la evidencia y el item de QA |
| `failures`, `hasFailures`, `more` | Las pruebas fallidas (`name` de cada una), si hay alguna y cuántas quedaron fuera |
| `moved`, `currentHead` | Si el merge request ya tiene otra cabeza, y cuál |

Un comentario que no se pudo publicar no cambia nada del QA: queda el evento `codehost.feedback_failed` con el motivo. Uno publicado deja `codehost.feedback_published` con su dirección.

### Artefactos de CI en la evidencia

Con `artifacts.jobs`, el QA de un merge request guarda junto a su evidencia lo que dejó el CI para ese mismo commit:

- `ci/jobs.json`: los jobs del pipeline más nuevo del commit, con su estado.
- `ci/<job>-<id>.zip`: el archivo de artefactos de cada job nombrado, pedido por el id del job y nunca por la rama.
- `ci/notes.txt`: lo que no se pudo obtener (un job que no existe, uno sin artefactos, uno que pasa el límite de tamaño, el servidor caído).

Todo entra en el manifiesto de la evidencia con su hash. El límite por archivo es de 50 MB, o el que indique `maxMegabytes`. Que falte un artefacto nunca cambia el veredicto.

Límites conocidos:

- El adaptador está probado contra un servidor de prueba en esta máquina, y la lectura con git contra un servidor git de prueba que exige el token. Todavía no contra el servidor real de un equipo: `codehost check` es la primera prueba, y solo lee.
- El Harness no dispara pipelines ni lee sus registros: solo guarda los artefactos de los jobs nombrados.
- No hay bloqueo del merge request según el veredicto (los "status checks" del servidor): el comentario informa, no impide.

### Que el QA de un merge request arranque solo (WP-ADR-053)

Por omisión, el QA de un merge request se pide a mano. Un proyecto puede pedir que arranque solo con `codeHost.intake`, por dos caminos que terminan en el mismo lugar:

```json
"codeHost": { "kind": "gitlab", "url": "https://gitlab.example.com", "project": "team/app",
  "intake": { "webhookSecret": "APP_HOOK_SECRET", "poll": true, "label": "qa", "drafts": false, "queueClass": "merge-request" } }
```

```
npm run harness -- intake serve [--port 45810] [--host 127.0.0.1] [--poll-minutes 5]
npm run harness -- intake poll [--project <proyecto>]     # preguntar una vez, ahora
npm run harness -- intake status [--project <proyecto>]   # los últimos eventos y qué se hizo con cada uno
npm run harness -- intake process [<evento>]              # atender lo pendiente, o reintentar uno que falló
```

- **El servidor avisa (webhook).** `intake serve` recibe los eventos en `/hooks/gitlab/<id del proyecto>`. En el servidor se configura esa dirección con los eventos de merge request y un secreto, que acá va en el archivo de `HARNESS_SECRET_<NOMBRE>_FILE`.
- **El Harness pregunta (sondeo).** Con `"poll": true`, `intake poll` o `intake serve --poll-minutes <n>` le piden al servidor sus merge requests abiertos hacia la rama base. Sirve cuando el servidor no puede llegar a esta máquina, que es lo normal en una instalación local.
- **Qué se toma:** los merge requests abiertos hacia la rama base del proyecto. Los borradores quedan afuera salvo `"drafts": true`. Con `label`, solo los que llevan esa etiqueta.
- **Qué pasa después** es lo mismo que al pedirlo a mano: se prueba la cabeza que nombra el servidor, la misma cabeza no se encola dos veces, y una nueva reemplaza lo pendiente de la anterior.
- **Un merge request cerrado o integrado** cancela lo que quedaba pendiente de él. Lo que ya está en curso termina.

Un evento se acepta solo si prueba de dónde viene:

- **Con un token de firma** (`whsec_...`, GitLab 19 en adelante): el Harness verifica la firma HMAC-SHA256 sobre el identificador, la fecha y el cuerpo, y rechaza una fecha a más de cinco minutos de la hora actual, para que una copia de un evento viejo no pueda reenviarse.
- **Con un secreto simple** (servidores anteriores): compara el token que envía el servidor. Prueba quién envía, no qué se envió ni cuándo; por eso conviene el token de firma cuando el servidor lo ofrece.
- **Un evento repetido es el mismo evento:** se reconoce por el identificador que le dio el servidor y no vuelve a actuar.
- **A quien no prueba nada se le responde siempre lo mismo,** exista o no el proyecto: la respuesta no revela nada.
- **Del evento solo se usa de qué merge request habla.** El estado y el commit se le preguntan al servidor. Del contenido del evento no se guarda nada más: ni nombres ni correos de personas.

`intake serve` es otra puerta que la API del Harness: no usa la clave de la instalación, no sirve la pantalla y no da ningún dato. Escucha solo en esta máquina; `--host` la abre a otras, y eso es una decisión de quien la corre. Lo que entra queda anotado antes de responder y se atiende después, de a un evento por vez; si el receptor se detiene, el siguiente retoma lo pendiente.

Límites conocidos:

- Solo actúan los eventos de merge request. Los de push, pipeline, job y despliegue se anotan y se dejan pasar.
- Con un secreto simple no hay control de fecha: un evento viejo capturado podría reenviarse, y lo único que haría es volver a preguntar por un merge request.
- El sondeo trae hasta 2000 merge requests abiertos por proyecto.
- Probado contra un servidor de prueba en esta máquina; falta el servidor real del equipo.

## Clases de cola y tiempos por etapa (WP-ADR-049)

Un worker toma siempre lo de mayor prioridad y, dentro de ella, lo más antiguo. La prioridad sale de la **clase de cola** con la que se encola el trabajo:

| Clase | Prioridad | Para qué |
|---|---|---|
| `hotfix` | P0 | Correcciones críticas |
| `merge-request` | P1 | La validación de un cambio. Es la clase de lo que se encola sin decir cuál |
| `smoke` | P1 | Comprobaciones rápidas |
| `regression` | P2 | Regresión ampliada |
| `performance` | P2 | Pruebas de rendimiento |
| `nightly` | P3 | Pruebas programadas |
| `maintenance` | P3 | Mantenimiento de la automatización |

```
npm run harness -- submit dev --project <id> --goal "<texto>" --class hotfix
npm run harness -- submit qa  --project <id> --branch <rama> --goal "<texto>" --class nightly
npm run harness -- prioritize <id> --class hotfix
```

- **La clase viaja con el trabajo.** La revisión, el QA y la aprobación que salen de un item heredan su clase: un hotfix va adelante en toda su cadena, no solo en su primer paso.
- **Se puede cambiar.** `prioritize` mueve un item y lo que salió de él que siga abierto. Lo que un worker ya tiene en manos sigue; lo que entregue después sale con la clase nueva.
- **Cada proyecto define las suyas.** El bloque `queue.classes` del perfil agrega clases o cambia la prioridad de las de arriba, y `queue.defaultClass` dice cuál se usa cuando no se indica ninguna. Una clase desconocida se rechaza con la lista de las que existen.
- **Nada interrumpe una corrida.** Un ambiente de QA lo usa un solo item a la vez, así que una prueba de rendimiento espera su turno y lo tiene en exclusiva; una clase más alta pasa adelante en la cola, no encima de lo que está corriendo.
- **Tope por proyecto.** `queue.maxConcurrent` limita cuántos items de un proyecto pueden estar en manos de workers a la vez, para que uno no se quede con todos. Cuando está lleno, los workers toman lo del proyecto siguiente. El tope de la máquina es la cantidad de workers que se levantan (`worker start --count N`).

### Tiempos

```
npm run harness -- times [--project <id>] [--days 30] [--class <nombre>]
```

El Harness mide cada etapa y la guarda por item e intento. `times` muestra, por proyecto y tipo de item, cuántas veces corrió cada una, la mediana, el percentil 95, la más larga y la suma: dónde se van las horas.

| Etapa | Qué mide |
|---|---|
| `queue_wait` | Desde que el item entró a la cola hasta que un worker lo tomó. Incluye la espera por un ambiente ocupado o por el tope del proyecto |
| `lease_acquisition` | Desde que lo tomó hasta tener reservado el ambiente |
| `deployment` | El despliegue del commit a probar. Si lo hace una persona, desde que se le pidió hasta que lo informó |
| `environment_readiness` | Comprobar que el ambiente responde y corre la versión pedida |
| `test_data_preparation` | El comando del proyecto que prepara los datos de la corrida. Solo si el proyecto lo declara |
| `test_checkout` | Preparar la suite: bajarla en su versión fijada e instalar lo que necesita |
| `test_execution` | La corrida de las pruebas |
| `test_data_cleanup` | Los comandos del proyecto que borran los datos de la corrida y verifican que no quedó nada. Solo si el proyecto los declara |
| `evidence_collection` | Reunir los registros y escribir la evidencia con su manifiesto |
| `failure_analysis` | La lectura de los fallos por el QA Lead. Solo cuando hubo algo que leer |
| `restore` | Volver el ambiente a su baseline y comprobarlo |
| `decision_wait` | Lo que una aprobación esperó en la bandeja hasta que una persona decidió |
| `total` | El turno completo del worker sobre el item |

Los mismos números están en la pantalla (vista Actividad, y el detalle de cada item) y en la API (`GET /api/v1/timings`). Medir nunca cambia un resultado: si un tiempo no se puede guardar, el item sigue y queda una línea en el registro del worker.

### Base atrasada

Una versión nueva del Harness puede traer cambios en la base. Todo comando que la usa se niega a trabajar si está atrasada y dice cómo ponerla al día: `npm run harness -- db migrate`. Así no falla a mitad de un item.

## Pantalla y API del Harness (WP-ADR-047 y 048)

```
npm run harness -- serve [--port 45800] [--read-only]
```

Abre en `http://127.0.0.1:45800/` la pantalla del Harness, y debajo de ella su API. La primera vez pide la clave de la instalación (el archivo `api-token`, junto al env file): se pega una vez y queda en esa pestaña del navegador, o en ese equipo si se marca recordarla.

### La pantalla

| Vista | Qué muestra | Qué se hace desde ella |
|---|---|---|
| Escritorio | Lo que espera la decisión de una persona: cambios, especificaciones, cambios a la suite, entregas y tickets, y los despliegues que le tocan a un operador | Aprobar, rechazar, leer el diff o el borrador, ver la cadena que llevó hasta ahí; tomar un despliegue, informar que se hizo o que falló, cancelarlo |
| El pool | Los items abiertos, o todos, con su clase de cola y su estado, y el trabajo que ningún worker vivo puede tomar | Encolar un cambio para un agente, o el QA de una rama, con su clase de cola |
| Ambientes | Cada ambiente de QA: estado, baseline, qué está desplegado, quién lo tiene y por qué está en cuarentena | Abrir su historial de despliegues y reservas |
| Actividad | Los últimos eventos del registro, y cuánto tarda cada etapa en los últimos 30 días | Abrir el item de cada uno: su cadena, sus corridas, su evidencia, sus tiempos, y pasarlo a otra clase de cola |

A la derecha queda siempre "el taller": los workers en marcha (con un enlace para pedirles que paren), los ambientes y lo último que pasó. La pantalla se actualiza sola cada cinco segundos, y no redibuja lo que la persona está escribiendo.

Una decisión nunca es de un solo clic:

- el primer botón abre un paso que dice, con palabras, qué se aprueba y qué pasa después; recién el segundo la envía;
- rechazar exige el motivo;
- lo que no se puede deshacer exige además marcar que se leyó: el borrador, antes de crear un ticket; el diff, antes de aprobar una entrega;
- si el diff o el borrador cambiaron después de que se pidió la aprobación, la pantalla lo avisa antes y el Harness rechaza la decisión, igual que en la línea de comandos;
- lo que se decide queda registrado a nombre de la persona, como hecho desde la web. El Harness sigue sin fusionar ni subir nada: muestra el comando para que lo ejecute la persona.

Con `--read-only` la pantalla muestra todo y no ofrece ninguna acción, y la API las rechaza: sirve para dejarla abierta en un monitor.

La pantalla son cuatro archivos de `web/`, sin dependencias ni paso de compilación. Está en inglés y en español, con tema claro y oscuro.

### La API

Lo mismo que hace la línea de comandos, en JSON, para la pantalla y para lo que una persona quiera correr en esta máquina.

| Dirección | Qué devuelve |
|---|---|
| `GET /api/v1/summary` | Items por estado, la bandeja, los workers, los ambientes y el trabajo que ningún worker vivo puede tomar |
| `GET /api/v1/projects` y `/projects/<id>` | Los proyectos registrados: repositorio, rama base, checks, QA, gestor, proveedor de código y base de conocimiento |
| `GET /api/v1/environments` y `/environments/<id>` | Estado, baseline, quién lo tiene reservado, por qué está en cuarentena y los datos de prueba sin verificar; con el id, sus despliegues y reservas |
| `GET /api/v1/work-items` | Items, del más nuevo al más viejo. Filtros: `project`, `status`, `type`, `pool` (varios con coma) y `limit` |
| `GET /api/v1/work-items/<id>` | El item, su cadena completa, su resultado, sus corridas, su evidencia, el espacio de datos de cada corrida de QA y cuánto tardó cada etapa |
| `GET /api/v1/inbox` | Aprobaciones pendientes, con su tipo (cambio, spec, suite, entrega, ticket o entrada de la base de conocimiento), y despliegues que esperan a un operador |
| `GET /api/v1/workers` | Los workers con su estado y sus capacidades |
| `GET /api/v1/events` | Los últimos eventos, o los posteriores a `after=<seq>` |
| `GET /api/v1/approvals/<id>/diff` | El diff del cambio que se pide aprobar, y si la rama se movió desde entonces |
| `GET /api/v1/approvals/<id>/draft` | El borrador del ticket, o de la entrada de la base de conocimiento, como se lee ahora, y si cambió desde que se propuso |
| `GET /api/v1/timings` | Cuánto tarda cada etapa, por proyecto y tipo de item. Filtros: `project`, `class` y `days` (30 si no se indica) |
| `GET /api/v1/qa-stats` | Las tasas de QA por proyecto: fallos, pruebas inestables, fallos excusados y retrabajos. Filtros: `project` y `days` (30 si no se indica) |

Las acciones son `POST` con cuerpo JSON, y siguen las mismas reglas que sus comandos:

| Dirección | Cuerpo | Equivale a |
|---|---|---|
| `POST /api/v1/approvals/<id>/approve` | `{ "note"? }` | `approve` |
| `POST /api/v1/approvals/<id>/reject` | `{ "note", "revise"? }` (la nota es obligatoria) | `reject` |
| `POST /api/v1/deployments/<id>/claim` | `{}` | `deploy claim` |
| `POST /api/v1/deployments/<id>/done` y `/failed` | `{ "commit"?, "note"?, "log"? }` | `deploy done` y `deploy failed` |
| `POST /api/v1/deployments/<id>/cancel` | `{ "note" }` | `deploy cancel` |
| `POST /api/v1/work-items` | `{ "type": "dev", "project", "goal", "risk"?, "class"?, "kb"? }`, `{ "type": "qa", "project", "branch", "goal", "class"? }` o `{ "type": "qa", "project", "mr", "goal"?, "class"? }` | `submit dev`, `submit qa --branch` y `submit qa --mr` |
| `POST /api/v1/work-items/<id>/prioritize` | `{ "class" }` | `prioritize` |
| `POST /api/v1/workers/stop` | `{ "id"? }` | `worker stop` |

Una aprobación cuyo contenido cambió responde 409; un pedido mal armado, 400; un gestor de incidencias, una base de conocimiento o un proveedor de código que no responde, 502.

Nunca confía en el origen de un pedido:

- escucha solo en `127.0.0.1`;
- cada llamada lleva la clave de la instalación: `Authorization: Bearer <clave>`. Está en el archivo `api-token`, junto al env file, y se crea la primera vez. Nunca se lee de la dirección;
- rechaza un `Host` que no sea esta máquina, para que una página de otro sitio no pueda apuntar un nombre hacia aquí;
- rechaza los pedidos que vienen de otro sitio (`Origin`) y no envía ningún encabezado CORS;
- un agente no puede leer la clave: su guardia solo le deja leer su worktree, y no tiene herramientas de red;
- una acción solo acepta un cuerpo `application/json` de hasta 256 KB: un formulario de otra página no puede armarlo;
- los archivos de la pantalla se sirven sin clave (no contienen ningún dato), bajo una política de contenido que no permite nada de otro sitio ni código en línea, y no se pueden mostrar dentro de otra página;
- todo texto que escribió un agente o una suite se muestra como texto, nunca como marcado.

## Retención de evidencia y registros (WP-ADR-058)

La evidencia crece, sobre todo con videos y trazas. El Harness dice qué pasó de su plazo y lo borra solo cuando una persona se lo pide. **Nada se borra solo.**

```
npm run harness -- retention plan [--project <id>]          # qué pasó de su plazo; solo lee
npm run harness -- retention apply [--project <id>] --yes   # borra exactamente eso, a nombre de quien lo corre
```

Cada proyecto fija sus plazos en el perfil, en días o `"forever"`:

```json
"retention": { "evidenceDays": 90, "logsDays": 180 }
```

| Plazo | Por defecto | Qué cubre |
|---|---|---|
| `evidenceDays` | 90 días | El paquete de evidencia de cada item (`evidence/<item>`), el paquete de un despliegue manual (`deployments/<pedido>`) y lo que un QA dejó en su carpeta de trabajo (`qa/<item>`) |
| `logsDays` | 180 días | Lo que escribió cada corrida de un agente (`runs/<item>`: el pedido, la salida y el registro de la guardia) y los archivos de registro de los workers (`logs/*.log`) |

**Reglas:**
- **El plazo de un item empieza cuando se cierra toda su cadena.** Mientras quede trabajo abierto o una aprobación sin decidir, nada de lo que produjo esa cadena es viejo.
- **Los hashes se conservan.** De un paquete de evidencia queda su `manifest.json`, y cada archivo conserva su fila en la base, con su hash, su tamaño y el momento en que se borró. `evidence verify` lo dice en lugar de dar el paquete por alterado.
- **Nunca se tocan** el registro de eventos ni ninguna fila de la base: items, corridas, aprobaciones y despliegues siguen ahí.
- **Queda registrado.** Cada borrado deja un evento `retention.removed` con el item, qué se fue, cuánto pesaba y quién lo pidió.
- **`apply` vuelve a calcular el plan** en el momento: borra lo que está vencido entonces, no una lista vieja. Sin `--yes` solo lo muestra.
- **Solo lo que es de un item.** Una carpeta que no corresponde a ningún item de la base no se lista ni se borra. Un enlace dentro de una carpeta se quita como enlace: lo que apunta afuera no se toca.
- **Los registros de los workers** son de la máquina, no de un proyecto: se rigen por el plazo más largo que pida algún proyecto y solo entran en un plan sin `--project`.

Conviene correr `backup` antes de aplicar un plan grande: lo borrado no se recupera desde el Harness.

## Respaldo y mudanza (WP-ADR-025)

```
npm run harness -- backup <carpeta>            # base + directorio de datos, con manifiesto SHA-256
npm run harness -- backup verify <respaldo>    # recalcula los hashes del respaldo

# en el destino: un env file propio, con base y carpeta de datos vacías
HARNESS_ENV_FILE=<env del destino> npm run harness -- restore <respaldo>
```

- `backup` deja afuera los worktrees, `experiments` y `node_modules`, y se niega mientras un worker tiene un lease.
- `restore` levanta la base del destino, restaura el volcado, copia los datos y reubica sus rutas (también hacia rutas POSIX). Recién da la restauración por buena si la cadena de eventos, toda la evidencia y cada aprobación pendiente se verifican en la copia.
- Los eventos y las decisiones nunca se reescriben.
- Para una segunda instancia en la misma máquina, el env file del destino lleva otro `HARNESS_PG_PORT`, otro `HARNESS_DATA_DIR` y `HARNESS_COMPOSE_PROJECT`.

## Secretos y registro de paquetes privados (WP-ADR-021 y 043)

El env file (`%USERPROFILE%\.harness\harness.env`) solo guarda rutas. Cada valor vive en su propio archivo, fuera del repositorio.

```
# un secreto cualquiera: NOMBRE se lee del archivo que indica esta clave
HARNESS_SECRET_<NOMBRE>_FILE=C:/ruta/al/archivo.txt

# un registro de paquetes npm propio: una plantilla que referencia sus secretos como ${NOMBRE}
HARNESS_NPMRC_FILE=C:/ruta/a/npmrc
```

Una plantilla de ejemplo, para un registro de paquetes privado con usuario y token:

```
registry=https://registry.npmjs.org/
@acme:registry=https://packages.example.com/api/v4/projects/7/packages/npm/
//packages.example.com/api/v4/projects/7/packages/npm/:username=${REGISTRY_USER}
//packages.example.com/api/v4/projects/7/packages/npm/:_authToken=${REGISTRY_TOKEN}
```

- **Secretos por nombre:** cada proyecto usa los que necesita, sin tocar el código. `HARNESS_NPM_TOKEN_FILE` (`NPM_TOKEN`) y `HARNESS_REDMINE_KEY_FILE` (`REDMINE_API_KEY`) conservan su clave propia.
- **Sin plantilla**, npm usa el registro público con `NPM_TOKEN`.
- **La plantilla nunca guarda una credencial:** nombra los registros y referencia cada secreto. Si trae un token escrito, el Harness la rechaza.
- **En la máquina:** `npm ci` recibe la plantilla como configuración y los valores por su ambiente.
- **En la imagen de QA:** el Harness resuelve la plantilla en memoria y se la pasa a la construcción como secreto (`NPMRC`). Se monta solo durante la instalación; no queda en ninguna capa ni en disco.
- **A quién llegan los valores:** solo al proceso que los necesita. Nunca a un agente, a un log, a un evento ni a un archivo que escriba el Harness.
- **Una variable con el nombre de un secreto no se hereda:** si el shell desde el que arranca el Harness ya tiene una variable llamada como un secreto configurado (por ejemplo, porque la dejó el instalador de otra herramienta), no pasa a los agentes ni a los comandos del proyecto. Un paso de instalación la recibe solo si la declara.
- **Al cambiar la plantilla** hay que registrar el proyecto de nuevo (`project add`), porque el perfil guarda qué secretos pide su instalación. Lo que una persona declaró, como el gestor de incidencias, se conserva.
- `doctor` verifica la plantilla y que exista el archivo de cada secreto, sin mostrar ningún valor.

## Proyecto real: Murano V3 `inventario` (piloto 2)

Sus paquetes privados se configuran como indica la sección anterior.

```
npm run harness -- project add mv3-inventario --source <ruta a la copia de inventario>
npm run harness -- submit dev --project mv3-inventario --risk R0 --allow <archivos> --goal "..."
```

- `project add` mantiene un clon propio en el directorio de datos y solo lee la copia del desarrollador (WP-ADR-019). La rama `development` del clon es un espejo de la de GitLab (WP-ADR-032): por ahora se lee de `refs/remotes/origin/development` de esa copia, sin hacer fetch en ella, y solo avanza por fast-forward. `--reset-base` reemplaza una rama con commits locales y deja su head anterior en una etiqueta. Después instala con `npm ci`, registra las pruebas que ya fallan en `development` y da de alta el ambiente `qa-mv3-inventario`. Repetirlo refresca el espejo y la línea base.
- **Checks:** `tsc --noEmit` y Jest contra la línea base. Un cambio pasa si no agrega fallas nuevas. Los archivos de las pruebas que ya fallan quedan cerrados a escritura, igual que `src/middlewares`, `src/globals` y `src/connections`. Un diff de más de 400 líneas es FAILED.
- **QA con base propia (WP-ADR-030, reemplaza al QA de humo de WP-ADR-020):** `profiles/mv3-inventario/compose.qa.yaml` levanta la app junto con MySQL 8.0 y Redis propios, en una red sin salida. El puerto lo publica un relé TCP con IP fija.
  - **La base:** se arma con `profiles/mv3-inventario/db/`: `01-schema.sql`, `02-users.sql` (`qa_inv` escribe, `qa_inv_con` solo lee) y `03-seed.sql`. Vive en tmpfs y el ambiente se recrea en cada despliegue, así que cada QA parte de la semilla.
  - **El esquema provisorio:** `01-schema.sql` es un placeholder con `inv_vehiculo`. Se reemplaza, con el mismo nombre, por el volcado de estructura de un esquema de tenant: `mysqldump --no-data --routines --triggers --events <esquema>`, sin `--databases`.
  - **La sesión de QA:** un JWT firmado con el secreto descartable del compose. Redis trae sembradas las claves de conexión y de desencriptado para la IP del relé. Nunca pasa por `seguridad`.
  - **La suite:** con `project add ... --suite k0lmena --k0lmenia <ruta>`, el perfil usa `mv3-inventario-qa-k0lmena`. Es el motor de k0lmenIA más `pilot/mv3-inventario-qa-k0lmena`:
    - `sesion-qa.steps.ts` firma el token y lo deja en `API_TOKEN`;
    - `contrato.feature` cubre el contrato y el acceso;
    - `vehiculos.feature` cubre los escenarios con base.

    El perfil corre con `not @requiere-volcado`. Sin `--suite`, sigue la suite node:test `pilot/mv3-inventario-qa`, con `smoke.test.js` y `database.test.js`.
  - **El nivel alcanzado:** `ARTIFACT_VERIFIED`, suficiente hasta R2.
- `--deny` suma a las zonas cerradas del perfil; nunca las reemplaza.
- `--reopen <archivo>` reabre, para ese item, un archivo de pruebas que ya falla en `development` (WP-ADR-022). Sus pruebas pasan a ser obligatorias, y el Harness compara sus aserciones con la base: si hay menos, o más pruebas saltadas o enfocadas, la verificación es FAILED. Lo mismo vale para cualquier `*.spec.ts` existente que el agente modifique.
- El check de Jest acepta rutas (WP-ADR-023): el agente y el revisor pueden correr `node node_modules/jest/bin/jest.js --no-coverage <ruta>` sobre archivos o carpetas del worktree, nunca con opciones.

### Entrega al equipo (WP-ADR-032)

En un proyecto con espejo, aprobar un cambio no imprime un merge: encola su entrega.

```
npm run harness -- approve <id>                 # encola la entrega del cambio
npm run harness -- worker --until-idle          # la entrega, su QA y la aprobación del push
npm run harness -- approve <id del push>        # A4: imprime el push; lo ejecuta la persona
npm run harness -- delivery verify <id del push>
npm run harness -- deliver <id>                 # un cambio aprobado antes de WP-ADR-032, o sobre una base nueva
```

- **La entrega** (item `delivery`, sin modelo) crea `harness/<id>` desde el head del espejo y reaplica los commits de la cadena aprobada que la base no tiene, sin `openspec/`, con su mensaje y su autor. Corre los checks del perfil, con la línea base de esa base, y pasa a QA.
- **Un conflicto o un check que falla** genera un retrabajo en el pool `dev` sobre la base nueva, con el diff aprobado entre los hallazgos. Un cambio que la base ya tiene no se entrega.
- **La excepción son los cambios que dependen de otros:** si la cadena se armó sobre cambios aprobados que la base todavía no tiene (por ejemplo, merges locales de antes de WP-ADR-032), la entrega queda `BLOCKED` con la lista de esos cambios y no genera retrabajo. Cuando se mergean en GitLab, se refresca el espejo con `project add` y se vuelve a correr `deliver <id>`.
- **Una spec** se entrega entera con su último item.
- **La aprobación del push** queda atada al SHA de `harness/<id>`. El comando sube ese SHA exacto con push options de GitLab: crea un MR en borrador hacia `development`, con título y descripción. El Harness no tiene ninguna credencial de escritura: el push lo hace la persona.
- **`delivery verify`** lee la rama en el origen del espejo y registra si coincide con lo aprobado (`delivery.verified`) o si hay otra cosa (`delivery.flagged`). Mientras el origen sea la copia del desarrollador, la rama aparece recién cuando esa copia hace fetch. El Harness nunca hace fetch ahí.

## Seguridad de las corridas

- Cada corrida de agente usa `--setting-sources ""`: no carga configuración de usuario ni del repositorio, y por eso los hooks de un repositorio no se ejecutan. Solo carga lo que pasa el Harness con `--settings`.
- La guardia (`src/guard/`) decide cada llamada a herramienta y falla cerrada:
  - escritura solo dentro del worktree y del alcance del item;
  - lectura solo dentro del worktree;
  - `.env*`, `.npmrc*`, `environments/` y `npm_token.txt`: nunca se leen ni se escriben;
  - comandos solo los listados, de a uno;
  - nunca commit, push ni borrados recursivos;
  - cualquier otra herramienta, denegada.
- La guardia también falla cerrada cuando falla ella misma (WP-ADR-045):
  - el hook se lanza directo, sin shell: el Node que corre el Harness y el script como argumento;
  - lleva `onFailure: "block"`: una llamada que la guardia no llegó a decidir, por error o por tiempo, no se ejecuta. Sin eso, Claude Code deja pasar la llamada por su flujo normal de permisos;
  - cada decisión tiene 60 segundos. `HARNESS_GUARD_TIMEOUT_SECONDS` en el env file cambia ese límite (entre 5 y 600).
- Una corrida en la que la guardia no decidió nada no se da por buena. Es una falla de la máquina y no del cambio, así que el item se reintenta más tarde en lugar de volver como retrabajo (WP-ADR-037).
- Secretos (WP-ADR-021): el Harness lee el archivo del token en memoria y lo pasa como variable de entorno solo al comando que lo declara (`npm ci`, `docker build` como secreto de BuildKit). El proceso del agente nunca lo recibe, y la salida de esos comandos se redacta.

## Comandos de desarrollo

| Comando | Qué hace |
|---|---|
| `npm test` | Pruebas. Las de base de datos usan PostgreSQL real, en la base `harness_test` |
| `npm run typecheck` | Verificación de tipos |
| `npm run spike:measure` | Mediciones del Spike 0 (proveedor falso por defecto) |
| `node spike/guard-check.ts` | Verifica la guardia contra Claude real con permisos inseguros a propósito |
| `node spike/review-check.ts <proyecto> <rama>` | Corre una revisión real sobre una rama, sin crear items ni eventos |

## Estructura

```
src/queue.ts, src/leases.ts      work items y leases con fencing
src/events.ts                    registro de eventos encadenado por hash
src/guard/                       guardia de política (decisión pura + hook)
src/handlers/                    spec, dev, review, qa (con el Lead), delivery; veredictos y traspasos
src/upstream.ts, src/delivery.ts espejo de la rama del equipo, lectura con token de solo lectura y entrega con push manual (WP-ADR-032 y 052)
src/codehost/, src/codehost.ts   proveedor de código (GitLab): QA de un merge request, artefactos de CI en la evidencia y comentario del veredicto (WP-ADR-052)
templates/codehost/              la plantilla del comentario que se usa cuando un proyecto no declara la suya
src/intake.ts, src/intake-server.ts  merge requests que arrancan su QA solos: webhooks verificados y sondeo (WP-ADR-053)
src/spec/                        OpenSpec CLI, lectura de tareas y escenarios, verificación del plan
src/qa/                          adaptadores de despliegue (Compose y manual) y de suite (node:test y k0lmena), recursos, evidencia
src/qa/test-data.ts              espacio de datos de cada corrida: comandos del proyecto para prepararlo, borrarlo y verificarlo (WP-ADR-055)
src/qa/artifacts.ts              lo que deja una corrida (capturas, trazas, videos, reportes) y cuánto de eso toma la evidencia (WP-ADR-057)
src/qa/known-failures.ts         fallos esperados: ticket abierto en el gestor y smoke de la corrida (WP-ADR-056)
src/qa/stats.ts                  tasas de QA: fallos, pruebas inestables, fallos excusados y retrabajos
src/approvals.ts                 aprobación atada al hash
src/api/server.ts                API HTTP local y archivos de la pantalla (WP-ADR-047 y 048)
web/                             la pantalla: una página, sus estilos, su comportamiento y sus textos
src/submit.ts                    encolar un cambio o un QA y cambiar su clase de cola, para la línea de comandos y la API
src/queue-classes.ts             clases de cola y su prioridad, las del Harness y las de cada proyecto (WP-ADR-049)
src/timings.ts                   cuánto tarda cada etapa: registro y estadísticas (WP-ADR-049)
src/tracker/, src/tickets.ts     gestor de incidencias (Redmine y Jira), borrador del ticket y su propuesta (WP-ADR-031 y 051)
templates/tickets/               la plantilla de ticket que se usa cuando un proyecto no declara la suya (WP-ADR-046)
src/knowledge/, src/knowledge.ts base de conocimiento del proyecto: carpeta de archivos o servidor MCP, consulta al empezar un item y entrada de un cambio aprobado (WP-ADR-050)
templates/knowledge/             la plantilla de entrada que se usa cuando un proyecto no declara la suya
src/worker.ts, src/cli.ts        worker de instancia única y línea de comandos
src/provider/                    Claude Code sin interfaz y proveedor falso
src/secrets.ts                   secretos por nombre, plantilla de npm y redacción (WP-ADR-021 y 043)
src/profile-file.ts, src/register.ts  perfil de un proyecto en un archivo y su alta (WP-ADR-044)
profiles/                        los perfiles que vienen con el Harness: demo-app y mv3-inventario
src/murano.ts, src/pilot.ts      lo único propio de esos dos: crear sus repositorios de suite la primera vez
src/scope.ts                     reapertura de archivos de la línea base por item
src/backup.ts                    respaldo, restauración y reubicación de rutas
src/retention.ts                 retención: qué pasó de su plazo y su borrado a pedido, con los hashes conservados (WP-ADR-058)
src/workers.ts, src/notify.ts    registro de workers y avisos desde el registro de eventos
profiles/mv3-inventario/         Dockerfile y Compose de QA del Harness para inventario
pilot/                           plantillas de demo-app, demo-qa, las features k0lmena de demo-app y la suite de humo de inventario
spike/                           mediciones y sondas
test/                            pruebas
```

## Reglas del repositorio

- Ninguna ruta absoluta en el código. Las rutas salen de la configuración.
- Finales de línea LF.
- Nada de scripts que solo funcionen en PowerShell.
- Ningún secreto en el repositorio.
