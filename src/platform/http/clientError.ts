/**
 * Erro do CLIENTE levantado fora do handler HTTP (infra/application): o errorHandler global o traduz em resposta 4xx com `code`,
 * em vez de 500. Ex.: id de outra empresa no corpo (422 INVALID_REFERENCE), recurso inexistente/de outra empresa (404 NOT_FOUND).
 */
export type ClientErrorStatus = 400 | 404 | 409 | 422;

export class ClientError extends Error {
  constructor(
    message: string,
    readonly status: ClientErrorStatus,
    readonly code: string,
  ) {
    super(message);
    this.name = "ClientError";
  }
}

/** 404: o recurso não existe NESTA empresa (também quando existe em outra: nunca revela a diferença). */
export class NotFoundError extends ClientError {
  constructor(message = "Registro não encontrado") {
    super(message, 404, "NOT_FOUND");
    this.name = "NotFoundError";
  }
}
