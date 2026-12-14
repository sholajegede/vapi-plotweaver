/** Where the bridge reports what happened. `console` works; so does pino or winston. */
export interface Logger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}
