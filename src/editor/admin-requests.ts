/** The initial value of a field holding the latest request, so it can always be aborted; it only has `abort`. */
export const NOTHING_TO_ABORT = { abort() {} } as unknown as JQuery.jqXHR<never>;

/** The status text of a request aborted because a newer one replaced it; jQuery puts it in the rejection's `statusText`. */
export const SUPERSEDED_ABORT_STATUS = 'superseded';

/**
 * Posts JSON to one of this plugin's admin routes; jQuery would form-encode an object `data`.
 * Aborts `supersededRequest` first, with `SUPERSEDED_ABORT_STATUS`.
 */
export function postJson<T>(url: string, body: unknown, supersededRequest: JQuery.jqXHR = NOTHING_TO_ABORT): JQuery.jqXHR<T> {
    supersededRequest.abort(SUPERSEDED_ABORT_STATUS);
    return $.ajax({ url, type: 'POST', contentType: 'application/json', data: JSON.stringify(body) });
}

/** The runtime's own error message for a failed admin request, else the HTTP status text. */
export function requestFailureReason(error: any): string {
    return error?.responseJSON?.error || error?.statusText || String(error);
}
