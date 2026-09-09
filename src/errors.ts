export class EarthSdkError extends Error {
  override name = 'EarthSdkError'
}
export class HttpError extends EarthSdkError {
  override name = 'HttpError'
  constructor(
    public readonly status: number,
    public readonly url: string,
  ) {
    super(`Earth endpoint returned HTTP ${status}: ${url}`)
  }
}
export class ProtocolError extends EarthSdkError {
  override name = 'ProtocolError'
}
export class NoDataError extends EarthSdkError {
  override name = 'NoDataError'
}
