/** A settings problem the user can fix; `status` is the HTTP status the UI server answers with. */
export class ProfileError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}
