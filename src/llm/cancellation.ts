import type { CancellationToken } from "../types";

export class UserCancelledError extends Error {
  constructor(message = "Transcript creation cancelled by user") {
    super(message);
    this.name = "UserCancelledError";
  }
}

/** Throws UserCancelledError if the Cancel button has been clicked. */
export function throwIfCancelled(token?: CancellationToken): void {
  if (token?.cancelled) {
    throw new UserCancelledError();
  }
}
