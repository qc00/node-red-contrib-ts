/** Posts JSON to one of this plugin's admin routes; jQuery would form-encode an object `data`. */
export function postJson<T>(url: string, body: unknown): JQuery.jqXHR<T> {
    return $.ajax({ url, type: 'POST', contentType: 'application/json', data: JSON.stringify(body) });
}

/**
 * Sends admin requests of one kind, each superseding the one before: sending aborts the previous request.
 * jQuery runs `then` callbacks later, so an answer can arrive just before its request is aborted; it is treated as superseded too.
 */
export class LatestAdminRequestSender {
    private latestRequest: JQuery.jqXHR | undefined;

    /** Settles like the request, but never once it is superseded, so callers handle only the latest answer. */
    async send<T>(startRequest: () => JQuery.jqXHR<T>): Promise<T> {
        this.abort();
        const request = this.latestRequest = startRequest();
        try {
            const answer = await request;
            if (this.latestRequest === request) return answer;
        } catch (error) {
            if (this.latestRequest === request) throw error;
        }
        return new Promise(() => {});
    }

    /** Aborts the latest request; it counts as superseded. */
    abort() {
        this.latestRequest?.abort();
        this.latestRequest = undefined;
    }
}

/** The runtime's own error message for a failed admin request, else the HTTP status text. */
export function requestFailureReason(error: any): string {
    return error?.responseJSON?.error || error?.statusText || String(error);
}
