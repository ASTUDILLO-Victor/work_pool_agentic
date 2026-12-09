# Harness — Spike 0

Primer código del Work Pool de agentes. Su alcance está en el plan del Spike 0 y su diseño en `../WORK-POOL-AGENT.md`.

## Requisitos

- Node 22.18 o superior (se usa 24). Ejecuta TypeScript directamente, sin compilar.
- Docker Desktop en marcha.
- Claude Code con la sesión iniciada (`claude auth login`).

## Puesta en marcha

```
npm install
npm run harness -- init      # crea %USERPROFILE%\.harness\harness.env (contraseña aleatoria y carpeta de datos)
npm run harness -- db up     # levanta PostgreSQL en 127.0.0.1:55432 y aplica las migraciones
npm run harness -- doctor    # diagnóstico; termina en 0 si todo está listo
```

El archivo de configuración queda fuera del repositorio y de la carpeta de datos. Para usar otro, definí `HARNESS_ENV_FILE`. Las variables de entorno del proceso tienen prioridad sobre el archivo.

## Comandos

| Comando | Qué hace |
|---|---|
| `npm run harness -- doctor [--json]` | Diagnóstico de la máquina. Salida 0 = listo; 1 = falta algo instalable; 2 = falta una acción humana; 3 = Node no sirve |
| `npm run harness -- db up` / `db migrate` / `db down` | Base de datos local. `down` la detiene y conserva el volumen |
| `npm run harness -- sweep` | Vence los leases sin heartbeat y marca los de personas que pasaron su plazo |
| `npm test` | Pruebas. Las de leases y cola corren contra PostgreSQL real, en la base `harness_test` |
| `npm run typecheck` | Verificación de tipos |
| `npm run spike:measure` | Corridas reales del Spike 0 contra Claude Code (consumen cuota) |

## Estructura

```
src/config.ts               configuración desde el archivo externo
src/db/                     conexión, migraciones y esquema
src/leases.ts               leases con token de fencing
src/queue.ts                admisión, toma y cierre de work items
src/runs.ts                 registro de ejecuciones
src/provider/               adaptador de proveedor (falso y Claude Code sin interfaz)
src/doctor.ts, src/cli.ts   diagnóstico y línea de comandos
spike/                      mediciones del Spike 0 y repositorio de prueba
test/                       pruebas
```

## Reglas del repositorio

- Ninguna ruta absoluta en el código. Las rutas salen de la configuración.
- Finales de línea LF.
- Nada de scripts que solo funcionen en PowerShell.
- Ningún secreto en el repositorio.
