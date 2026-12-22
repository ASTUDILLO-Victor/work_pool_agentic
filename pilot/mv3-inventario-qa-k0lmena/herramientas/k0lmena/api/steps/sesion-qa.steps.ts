// api/steps/sesion-qa.steps.ts
//
// Sesión de QA del ambiente de inventario del Harness (WP-ADR-030). La suite nunca hace login contra
// seguridad: firma su propio token HS256 con la clave descartable del ambiente, y el ambiente trae
// sembradas en Redis las claves de conexión de esa sesión (compose.qa.yaml del Harness).
//
// Al cargar deja dos tokens en el entorno, para los pasos comunes:
//   API_TOKEN              la sesión de QA: "el request usa el token de autenticación"
//   QA_TOKEN_SIN_CONEXION  un usuario sin conexión sembrada en Redis:
//                          "el request usa el header "Authorization" con valor "Bearer {QA_TOKEN_SIN_CONEXION}""
// Los valores salen de este archivo, nunca del .env ni de la terminal: el Harness no deja pasar
// API_TOKEN al motor, así que no hay otra fuente posible.
import { createHmac } from 'crypto';

const CLAVE_TOKEN_QA = 'harness-qa-db-key-not-a-secret';
const SESION_QA = { codUsuario: 1, codEmpresa: 1, hashUsuario: 'harness-qa', keyAutorizacion: 'QA' };
const VIGENCIA_SEGUNDOS = 2 * 60 * 60;

const base64url = (valor: unknown): string => Buffer.from(JSON.stringify(valor)).toString('base64url');

function firmarToken(claims: Record<string, unknown>): string {
  const ahora = Math.floor(Date.now() / 1000);
  const sinFirma = `${base64url({ alg: 'HS256', typ: 'JWT' })}.${base64url({ ...claims, iat: ahora, exp: ahora + VIGENCIA_SEGUNDOS })}`;
  return `${sinFirma}.${createHmac('sha256', CLAVE_TOKEN_QA).update(sinFirma).digest('base64url')}`;
}

process.env.API_TOKEN = firmarToken(SESION_QA);
process.env.QA_TOKEN_SIN_CONEXION = firmarToken({ ...SESION_QA, codUsuario: 2 });
