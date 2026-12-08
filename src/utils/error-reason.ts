const ERROR_REASON_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;

export function sanitizeErrorReason(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }

  const reason = value.trim();

  return ERROR_REASON_PATTERN.test(reason) ? reason : null;
}

// 外部调用的错误都带脱敏后的 reason，其余错误不向用户展示内容。
export function getErrorReason(error: unknown): string {
  return sanitizeErrorReason((error as { reason?: unknown } | null)?.reason) ?? "unknown_error";
}
