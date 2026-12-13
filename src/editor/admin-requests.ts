declare const $: any;

export function postJson<T>(url: string, body: unknown): Promise<T> {
    return new Promise((resolve, reject) => {
        $.ajax({ url, type: 'POST', contentType: 'application/json', data: JSON.stringify(body) }).done(resolve).fail(reject);
    });
}

/** The runtime's own error message for a failed admin request, else the HTTP status text. */
export function requestFailureReason(error: any): string {
    return error?.responseJSON?.error || error?.statusText || String(error);
}
