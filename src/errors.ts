/** An expected failure with a stable code that clients and agents can act on. */
export class AppError extends Error {
  constructor(
    public code: string,
    message: string,
    public details: Record<string, unknown> = {},
    public status = 400,
  ) {
    super(message);
  }
}
