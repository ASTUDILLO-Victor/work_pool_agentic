# Harness

Work Pool de agentes, versión local. El diseño está en `../WORK-POOL-AGENT.md`, las mediciones de la ejecución sin interfaz en `../SPIKE-0-RESULTADOS.md`.

## El circuito

```
submit dev ─► dev     un agente (Opus) cambia el código en su propio worktree; el Harness corre los checks,
                      compara los archivos con el alcance y hace commit en la rama del item
          ─► review   otro agente, con contexto limpio y sin poder escribir, juzga el diff;
                      puede correr los checks del item (WP-ADR-018)
          ─► qa       sin modelo: despliega el commit exacto con Docker Compose, verifica /version,
                      corre la suite de QA fijada, guarda evidencia y restaura el baseline
          ─► approval la persona decide en la bandeja; la aprobación queda atada al hash del commit y del diff
```

Un fallo de checks, revisión o QA crea un retrabajo con los hallazgos textuales, hasta dos ciclos; después decide la persona. Las fallas de QA viajan por la cadena como contrato del producto. El Harness nunca hace merge ni push.

## Requisitos

- Node 22.18 o superior (se usa 24). Ejecuta TypeScript directamente, sin compilar.
- Docker Desktop en marcha.
- Claude Code con la sesión iniciada (`claude auth login`). Los hooks se ejecutan con `node` del PATH.

## Puesta en marcha

```
npm install
npm run harness -- init        # crea %USERPROFILE%\.harness\harness.env (contraseña aleatoria y carpeta de datos)
npm run harness -- db up       # PostgreSQL en 127.0.0.1:55432, con migraciones
npm run harness -- doctor      # termina en 0 si todo está listo
npm run harness -- pilot init  # crea demo-app y demo-qa en la carpeta de datos y registra el ambiente qa-demo-app
```

## Uso

```
npm run harness -- submit dev --project demo-app --goal "Agregar GET /api/word-count ..."
npm run harness -- worker --until-idle      # procesa hasta que solo queda la persona
npm run harness -- status <id>              # la cadena completa, con veredictos y motivos
npm run harness -- inbox                    # aprobaciones pendientes
npm run harness -- approve <id>             # imprime el merge; lo ejecuta la persona
npm run harness -- reject <id> --note "..."
```

QA directo de una rama existente: `submit qa --project demo-app --branch <rama> --goal "<qué debe hacer el cambio>"`.

Integridad: `events verify` recalcula la cadena de eventos y `evidence verify <id>` recalcula la evidencia de un item de QA.

## Seguridad de las corridas

- Cada corrida de agente usa `--setting-sources ""`: no carga configuración de usuario ni del repositorio, y por eso los hooks de un repositorio no se ejecutan. Solo carga lo que pasa el Harness con `--settings`.
- La guardia (`src/guard/`) decide cada llamada a herramienta y falla cerrada:
  - escritura solo dentro del worktree y del alcance del item;
  - lectura solo dentro del worktree;
  - comandos solo los listados, de a uno;
  - nunca commit, push ni borrados recursivos;
  - cualquier otra herramienta, denegada.
- Una corrida con guardia en la que el hook nunca se ejecutó se trata como error.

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
src/handlers/                    dev, review, qa; veredictos y traspasos
src/qa/                          adaptadores de despliegue y suite, recursos, evidencia
src/approvals.ts                 aprobación atada al hash
src/worker.ts, src/cli.ts        worker de instancia única y línea de comandos
src/provider/                    Claude Code sin interfaz y proveedor falso
pilot/                           plantillas de demo-app y demo-qa
spike/                           mediciones y sondas
test/                            pruebas
```

## Reglas del repositorio

- Ninguna ruta absoluta en el código. Las rutas salen de la configuración.
- Finales de línea LF.
- Nada de scripts que solo funcionen en PowerShell.
- Ningún secreto en el repositorio.
