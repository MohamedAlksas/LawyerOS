import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { putFileWithProgress } from '@/components/documents/document-ui-helpers';

type XhrEventHandler = ((event: unknown) => void) | null;

class FakeXMLHttpRequest {
  static instances: FakeXMLHttpRequest[] = [];
  static throwOnOpen: Error | null = null;
  static throwOnSetHeader: Error | null = null;
  static throwOnSend: Error | null = null;

  openCalls: Array<{ method: string; url: string; async: boolean }> = [];
  headers = new Map<string, string>();
  sendCalls = 0;
  abortCalls = 0;
  timeout = 0;
  status = 0;
  responseText = '';

  onload: XhrEventHandler = null;
  onerror: XhrEventHandler = null;
  onabort: XhrEventHandler = null;
  ontimeout: XhrEventHandler = null;

  upload: { onprogress: XhrEventHandler } = {
    onprogress: null,
  };

  constructor() {
    FakeXMLHttpRequest.instances.push(this);
  }

  open(method: string, url: string, async: boolean) {
    this.openCalls.push({ method, url, async });
    if (FakeXMLHttpRequest.throwOnOpen) {
      throw FakeXMLHttpRequest.throwOnOpen;
    }
  }

  setRequestHeader(name: string, value: string) {
    this.headers.set(name, value);
    if (FakeXMLHttpRequest.throwOnSetHeader) {
      throw FakeXMLHttpRequest.throwOnSetHeader;
    }
  }

  send() {
    this.sendCalls += 1;
    if (FakeXMLHttpRequest.throwOnSend) {
      throw FakeXMLHttpRequest.throwOnSend;
    }
  }

  abort() {
    this.abortCalls += 1;
    // Mirror Chromium's synchronous abort event dispatch during xhr.abort()
    this.onabort?.({});
  }
}

function makeSyntheticFile(): File {
  return new File(['%PDF-1.4\n%%EOF'], 'synthetic-test.pdf', {
    type: 'application/pdf',
  });
}

describe('R1-02 putFileWithProgress deterministic terminal semantics', () => {
  const originalXhr = globalThis.XMLHttpRequest;
  const originalWindow = (globalThis as { window?: unknown }).window;

  beforeEach(() => {
    FakeXMLHttpRequest.instances = [];
    FakeXMLHttpRequest.throwOnOpen = null;
    FakeXMLHttpRequest.throwOnSetHeader = null;
    FakeXMLHttpRequest.throwOnSend = null;
    vi.useFakeTimers();

    (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = FakeXMLHttpRequest;
    if (!originalWindow) {
      (globalThis as { window?: unknown }).window = {
        setTimeout: globalThis.setTimeout.bind(globalThis),
        clearTimeout: globalThis.clearTimeout.bind(globalThis),
      };
    }
  });

  afterEach(() => {
    vi.useRealTimers();
    (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = originalXhr;
    if (!originalWindow) {
      delete (globalThis as { window?: unknown }).window;
    }
  });

  it('R1-02-A: genuine timeout rejects with TimeoutError even when xhr.abort() dispatches onabort synchronously', async () => {
    const promise = putFileWithProgress({
      url: '/api/documents/uploads/att-1/content',
      contentType: 'application/pdf',
      file: makeSyntheticFile(),
      timeoutMs: 80,
    });

    const xhr = FakeXMLHttpRequest.instances[0];
    expect(xhr).toBeDefined();
    expect(xhr.sendCalls).toBe(1);

    const assertion = expect(promise).rejects.toMatchObject({
      name: 'TimeoutError',
    });
    await vi.advanceTimersByTimeAsync(80);
    await assertion;
    expect(xhr.abortCalls).toBe(1);
  });

  it('R1-02-A (native ontimeout): xhr.ontimeout rejects with TimeoutError', async () => {
    const promise = putFileWithProgress({
      url: '/api/documents/uploads/att-timeout/content',
      contentType: 'application/pdf',
      file: makeSyntheticFile(),
      timeoutMs: 120_000,
    });

    const xhr = FakeXMLHttpRequest.instances[0];
    expect(xhr).toBeDefined();
    expect(typeof xhr.ontimeout).toBe('function');

    const assertion = expect(promise).rejects.toMatchObject({
      name: 'TimeoutError',
    });
    xhr.ontimeout?.({});
    await assertion;
  });

  it('R1-02-B: explicit AbortController cancellation rejects with AbortError and aborts XHR', async () => {
    const controller = new AbortController();
    const promise = putFileWithProgress({
      url: '/api/documents/uploads/att-2/content',
      contentType: 'application/pdf',
      file: makeSyntheticFile(),
      signal: controller.signal,
      timeoutMs: 120_000,
    });

    const xhr = FakeXMLHttpRequest.instances[0];
    const assertion = expect(promise).rejects.toMatchObject({
      name: 'AbortError',
    });
    controller.abort();
    await assertion;
    expect(xhr.abortCalls).toBe(1);
  });

  it('R1-02-C: already-aborted signal rejects immediately with AbortError without opening or sending XHR', async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(
      putFileWithProgress({
        url: '/api/documents/uploads/att-3/content',
        contentType: 'application/pdf',
        file: makeSyntheticFile(),
        signal: controller.signal,
        timeoutMs: 120_000,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });

    expect(FakeXMLHttpRequest.instances.length).toBe(0);
  });

  it('R1-02-D: network error rejects with network Error (not AbortError or TimeoutError)', async () => {
    const promise = putFileWithProgress({
      url: '/api/documents/uploads/att-4/content',
      contentType: 'application/pdf',
      file: makeSyntheticFile(),
      timeoutMs: 120_000,
    });

    const xhr = FakeXMLHttpRequest.instances[0];
    const assertion = promise.then(
      () => {
        throw new Error('Expected rejection');
      },
      (err: Error) => {
        expect(err).toBeInstanceOf(Error);
        expect(err.name).not.toBe('AbortError');
        expect(err.name).not.toBe('TimeoutError');
      },
    );
    xhr.onerror?.({});
    await assertion;
  });

  it('R1-02-E: successful 200 JSON response resolves exactly once', async () => {
    const promise = putFileWithProgress({
      url: '/api/documents/uploads/att-5/content',
      contentType: 'application/pdf',
      file: makeSyntheticFile(),
      timeoutMs: 120_000,
    });

    const xhr = FakeXMLHttpRequest.instances[0];
    xhr.status = 200;
    xhr.responseText = JSON.stringify({ success: true, data: { id: 'att-5' } });
    xhr.onload?.({});

    const result = await promise;
    expect(result).toEqual({
      ok: true,
      status: 200,
      body: { success: true, data: { id: 'att-5' } },
    });
  });

  it('R1-02-F: HTTP error statuses preserve exact status and application body (including empty/invalid JSON)', async () => {
    for (const testCase of [
      { status: 400, text: '{"success":false,"code":"VALIDATION_ERROR","error":"bad"}', expectedBody: { success: false, code: 'VALIDATION_ERROR', error: 'bad' } },
      { status: 401, text: '{"success":false,"code":"UNAUTHORIZED","error":"auth"}', expectedBody: { success: false, code: 'UNAUTHORIZED', error: 'auth' } },
      { status: 403, text: '{"success":false,"code":"FORBIDDEN","error":"forbidden"}', expectedBody: { success: false, code: 'FORBIDDEN', error: 'forbidden' } },
      { status: 409, text: '{"success":false,"code":"CONCURRENCY_CONFLICT","error":"conflict"}', expectedBody: { success: false, code: 'CONCURRENCY_CONFLICT', error: 'conflict' } },
      { status: 413, text: '', expectedBody: null },
      { status: 422, text: 'not-json', expectedBody: null },
      { status: 500, text: '{"success":false,"code":"INTERNAL","error":"boom"}', expectedBody: { success: false, code: 'INTERNAL', error: 'boom' } },
    ]) {
      FakeXMLHttpRequest.instances = [];
      const promise = putFileWithProgress({
        url: '/api/documents/uploads/att-err/content',
        contentType: 'application/pdf',
        file: makeSyntheticFile(),
        timeoutMs: 120_000,
      });
      const xhr = FakeXMLHttpRequest.instances[0];
      xhr.status = testCase.status;
      xhr.responseText = testCase.text;
      xhr.onload?.({});

      const result = await promise;
      expect(result).toEqual({
        ok: false,
        status: testCase.status,
        body: testCase.expectedBody,
      });
    }
  });

  it('R1-02-G: late onload/onerror/onabort/ontimeout after timeout or abort do not alter outcome or throw', async () => {
    const promise = putFileWithProgress({
      url: '/api/documents/uploads/att-7/content',
      contentType: 'application/pdf',
      file: makeSyntheticFile(),
      timeoutMs: 50,
    });
    const xhr = FakeXMLHttpRequest.instances[0];
    const savedOnLoad = xhr.onload;
    const savedOnError = xhr.onerror;
    const savedOnAbort = xhr.onabort;
    const savedOnTimeout = xhr.ontimeout;

    const assertion = expect(promise).rejects.toMatchObject({ name: 'TimeoutError' });
    await vi.advanceTimersByTimeAsync(50);
    await assertion;

    expect(() => {
      savedOnLoad?.({});
      savedOnError?.({});
      savedOnAbort?.({});
      savedOnTimeout?.({});
    }).not.toThrow();
  });

  it('R1-02-H: successful completion clears timeout timer and removes AbortSignal listener', async () => {
    const controller = new AbortController();
    const removeSpy = vi.spyOn(controller.signal, 'removeEventListener');

    const promise = putFileWithProgress({
      url: '/api/documents/uploads/att-8/content',
      contentType: 'application/pdf',
      file: makeSyntheticFile(),
      signal: controller.signal,
      timeoutMs: 5_000,
    });
    expect(vi.getTimerCount()).toBe(1);

    const xhr = FakeXMLHttpRequest.instances[0];
    xhr.status = 200;
    xhr.responseText = '{"success":true,"data":{"id":"att-8"}}';
    xhr.onload?.({});
    await promise;

    expect(vi.getTimerCount()).toBe(0);
    expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function));
  });

  it('R1-02-I: upload.onprogress clamps computable values to 0..100 and emits null when length is unknown', async () => {
    const reports: Array<number | null> = [];
    const promise = putFileWithProgress({
      url: '/api/documents/uploads/att-9/content',
      contentType: 'application/pdf',
      file: makeSyntheticFile(),
      timeoutMs: 5_000,
      onProgress: (pct) => reports.push(pct),
    });
    const xhr = FakeXMLHttpRequest.instances[0];

    xhr.upload.onprogress?.({ lengthComputable: true, loaded: -5, total: 100 });
    xhr.upload.onprogress?.({ lengthComputable: true, loaded: 35, total: 100 });
    xhr.upload.onprogress?.({ lengthComputable: true, loaded: 150, total: 100 });
    xhr.upload.onprogress?.({ lengthComputable: false, loaded: 50, total: 0 });
    xhr.upload.onprogress?.({ lengthComputable: true, loaded: 10, total: 0 });

    xhr.status = 200;
    xhr.responseText = '{"success":true,"data":{}}';
    xhr.onload?.({});
    await promise;

    expect(reports).toEqual([0, 35, 100, null, null]);
  });

  it('R1-02-J: late upload.onprogress after terminal failure does not invoke onProgress', async () => {
    const reports: Array<number | null> = [];
    const promise = putFileWithProgress({
      url: '/api/documents/uploads/att-10/content',
      contentType: 'application/pdf',
      file: makeSyntheticFile(),
      timeoutMs: 40,
      onProgress: (pct) => reports.push(pct),
    });
    const xhr = FakeXMLHttpRequest.instances[0];
    const savedProgress = xhr.upload.onprogress;
    xhr.upload.onprogress?.({ lengthComputable: true, loaded: 25, total: 100 });

    const assertion = expect(promise).rejects.toMatchObject({ name: 'TimeoutError' });
    await vi.advanceTimersByTimeAsync(40);
    await assertion;

    savedProgress?.({ lengthComputable: true, loaded: 80, total: 100 });
    expect(reports).toEqual([25]);
  });

  it('R1-02-Q: synchronous XHR open/setRequestHeader/send failures reject cleanly and clear timers and abort listeners', async () => {
    for (const mode of ['open', 'header', 'send'] as const) {
      FakeXMLHttpRequest.instances = [];
      FakeXMLHttpRequest.throwOnOpen = mode === 'open' ? new Error('open failed') : null;
      FakeXMLHttpRequest.throwOnSetHeader = mode === 'header' ? new Error('header failed') : null;
      FakeXMLHttpRequest.throwOnSend = mode === 'send' ? new Error('send failed') : null;

      const controller = new AbortController();
      const removeSpy = vi.spyOn(controller.signal, 'removeEventListener');

      await expect(
        putFileWithProgress({
          url: '/api/documents/uploads/att-sync/content',
          contentType: 'application/pdf',
          file: makeSyntheticFile(),
          signal: controller.signal,
          timeoutMs: 5_000,
        }),
      ).rejects.toThrow();

      expect(vi.getTimerCount()).toBe(0);
      expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function));
    }
  });
});
