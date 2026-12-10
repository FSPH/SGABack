/** Eventos gravados em auth_audit_log (coluna `event`): minúsculas com ponto/underscore (CHECK auth_audit_log_event_check). */
export const AUTH_AUDIT = {
  LOGIN_OK: "login.ok",
  LOGIN_FAILED: "login.failed",
  LOGIN_LOCKED: "login.locked",
  LOGOUT: "logout",
  REFRESH_REUSE: "refresh.reuse",
  REFRESH_GRACE: "refresh.grace",
  PASSWORD_CHANGED: "password.changed",
  PASSWORD_RESET: "password.reset",
  USER_CREATED: "user.created",
  USER_UPDATED: "user.updated",
  USER_ACTIVATED: "user.activated",
  USER_DEACTIVATED: "user.deactivated",
  USER_UNLOCKED: "user.unlocked",
  USER_PERMISSIONS_CHANGED: "user.permissions_changed",
  ROLE_CREATED: "role.created",
  ROLE_UPDATED: "role.updated",
  ROLE_DELETED: "role.deleted",
  ROLE_CLONED: "role.cloned",
  EMPRESA_CREATED: "empresa.created",
  EMPRESA_UPDATED: "empresa.updated",
  EMPRESA_CEILING_CHANGED: "empresa.ceiling_changed",
} as const;

export type AuthAuditEvent = (typeof AUTH_AUDIT)[keyof typeof AUTH_AUDIT];
