# Vehículos de inventario contra la base de QA del Harness (WP-ADR-030).
# Semilla de la empresa 1: QAA-0001 (código 1) y QAA-0002 (código 2), activos.
# Los escenarios que escriben crean sus propias placas con {aleatorio}, así no dependen del orden
# ni de una corrida anterior.
@inventario @api @vehiculos
Feature: Vehículos de la empresa

  Background:
    Given el request usa el token de autenticación

  Scenario: Lista los vehículos de la empresa
    When envío un GET a "/api/inventario/vehiculo?codEmpresa=1&codBodega=null&campoBusqueda=&estado=&order=&orderBy=&limit=50&offset=0"
    Then el status de la respuesta es 200
    And la lista "data.registros" de la respuesta tiene un elemento con "placas" igual a "QAA-0001"
    And la lista "data.registros" de la respuesta tiene un elemento con "placas" igual a "QAA-0002"

  Scenario: Consulta un vehículo por su código
    When envío un GET a "/api/inventario/vehiculo/1/1"
    Then el status de la respuesta es 200
    And el campo "data.placas" de la respuesta es "QAA-0001"
    And el campo "data.estado" de la respuesta es "A"

  Scenario: Un vehículo que no existe se informa
    When envío un GET a "/api/inventario/vehiculo/1/999999"
    Then el status de la respuesta es 400
    And el campo "msj" de la respuesta es "No existe vehiculo"

  Scenario: Registra un vehículo con el código que le da la empresa
    When envío un POST a "/api/inventario/vehiculo" con el body:
      """
      { "codEmpresa": 1, "marca": "QA", "placas": "QAB-{aleatorio}", "descripcion": "Alta de prueba", "codBodega": null, "estado": "A" }
      """
    Then el status de la respuesta es 200
    And el campo "data.codTransporte" de la respuesta es de tipo "number"
    When guardo el campo "data.codTransporte" de la respuesta como "codNuevo"
    And envío un GET a "/api/inventario/vehiculo/1/{codNuevo}"
    Then el status de la respuesta es 200
    And el campo "data.placas" de la respuesta es "QAB-{aleatorio}"
    And el campo "data.estado" de la respuesta es "A"

  Scenario: Las placas se guardan sin espacios al principio ni al final
    When envío un POST a "/api/inventario/vehiculo" con el body:
      """
      { "codEmpresa": 1, "marca": "QA", "placas": "  QAD-{aleatorio}  ", "descripcion": "Alta con espacios", "codBodega": null, "estado": "A" }
      """
    Then el status de la respuesta es 200
    When guardo el campo "data.codTransporte" de la respuesta como "codNuevo"
    And envío un GET a "/api/inventario/vehiculo/1/{codNuevo}"
    Then el campo "data.placas" de la respuesta es "QAD-{aleatorio}"

  Scenario: No registra placas que ya tiene otro vehículo, sin importar mayúsculas
    When envío un POST a "/api/inventario/vehiculo" con el body:
      """
      { "codEmpresa": 1, "marca": "QA", "placas": "qaa-0001", "descripcion": "Placas repetidas", "codBodega": null, "estado": "A" }
      """
    Then el status de la respuesta es 400
    And el campo "msj" de la respuesta es "Ya existe registro con el nombre qaa-0001"

  # Regresión del piloto 3: el update validaba las placas con un codEmpresa vacío y nunca encontraba el duplicado.
  @piloto-3
  Scenario: No permite editar un vehículo con las placas de otro
    When envío un PUT a "/api/inventario/vehiculo/1/2" con el body:
      """
      { "marca": "QA", "placas": "QAA-0001", "descripcion": "Segundo vehiculo de prueba", "codBodega": null, "estado": "A" }
      """
    Then el status de la respuesta es 400
    And el campo "msj" de la respuesta es "Ya existe registro con el nombre QAA-0001"

  @piloto-3
  Scenario: Edita un vehículo conservando sus propias placas
    When envío un PUT a "/api/inventario/vehiculo/1/2" con el body:
      """
      { "marca": "QA", "placas": "QAA-0002", "descripcion": "Editado {aleatorio}", "codBodega": null, "estado": "A" }
      """
    Then el status de la respuesta es 200
    When envío un GET a "/api/inventario/vehiculo/1/2"
    Then el campo "data.descripcion" de la respuesta es "Editado {aleatorio}"
    And el campo "data.placas" de la respuesta es "QAA-0002"

  Scenario: Eliminar un vehículo lo inactiva sin borrarlo
    When envío un POST a "/api/inventario/vehiculo" con el body:
      """
      { "codEmpresa": 1, "marca": "QA", "placas": "QAC-{aleatorio}", "descripcion": "Para inactivar", "codBodega": null, "estado": "A" }
      """
    Then el status de la respuesta es 200
    When guardo el campo "data.codTransporte" de la respuesta como "codNuevo"
    And envío un DELETE a "/api/inventario/vehiculo/1/{codNuevo}"
    Then el status de la respuesta es 200
    When envío un GET a "/api/inventario/vehiculo/1/{codNuevo}"
    Then el status de la respuesta es 200
    And el campo "data.estado" de la respuesta es "I"
