# Contrato y acceso del microservicio de inventario de Murano V3.
# Corre contra el ambiente de QA del Harness: el Harness fija API_BASEURL con la URL del ambiente.
# El token de tokenMdw es global, así que una muestra de módulos alcanza para ver que nada queda abierto.
@inventario @api @contrato
Feature: Contrato y acceso de inventario

  Scenario: Publica su contrato OpenAPI y la referencia de la API
    When envío un GET a "/openapi.json"
    Then el status de la respuesta es 200
    And la respuesta contiene el campo "openapi"
    And la respuesta contiene el campo "paths"
    When envío un GET a "/docs"
    Then el status de la respuesta es 200

  Scenario Outline: Sin token, <modulo> rechaza el request
    Given el request no envía token de autenticación
    When envío un GET a "<ruta>"
    Then el status de la respuesta es 401

    Examples:
      | modulo    | ruta                                  |
      | vehiculo  | /api/inventario/vehiculo              |
      | producto  | /api/inventario/producto              |
      | bodega    | /api/inventario/bodega                |
      | marcas    | /api/inventario/marcas                |
      | categoria | /api/inventario/categoria             |

  Scenario: Un token falsificado se rechaza
    Given el request usa el header "Authorization" con valor "Bearer token.falsificado.valor"
    When envío un GET a "/api/inventario/vehiculo/1/1"
    Then el status de la respuesta es 401

  Scenario: Un usuario sin conexión registrada en la sesión se rechaza
    Given el request usa el header "Authorization" con valor "Bearer {QA_TOKEN_SIN_CONEXION}"
    When envío un GET a "/api/inventario/vehiculo/1/1"
    Then el status de la respuesta es 401
