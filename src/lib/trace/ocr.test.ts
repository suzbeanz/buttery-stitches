import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import tesseract from "tesseract.js/package.json";
import { readTextLines, READER_SCRIPT } from "./ocr";

const createWorker = vi.hoisted(() => vi.fn());
vi.mock("tesseract.js", () => ({ createWorker, PSM: { SINGLE_LINE: "7" }, OEM: { LSTM_ONLY: 1 } }));

const line = {} as HTMLCanvasElement;
const worker = () => ({
  setParameters: vi.fn(async () => {}),
  recognize: vi.fn(async () => ({ data: { text: "HELLO", confidence: 91 } })),
  terminate: vi.fn(async () => {}),
});

describe("readTextLines — starting the text reader", () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    createWorker.mockReset();
    fetchMock.mockReset().mockResolvedValue({ ok: true });
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("reads each line, then shuts the engine down", async () => {
    const w = worker();
    createWorker.mockResolvedValue(w);
    expect(await readTextLines([line, line])).toEqual([
      { text: "HELLO", confidence: 91 },
      { text: "HELLO", confidence: 91 },
    ]);
    expect(w.terminate).toHaveBeenCalledOnce();
  });
  it("offline: resolves to null without ever making a worker (its failure is a page error)", async () => {
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
    expect(await readTextLines([line])).toBeNull();
    fetchMock.mockResolvedValue({ ok: false, status: 403 });
    expect(await readTextLines([line])).toBeNull();
    expect(createWorker).not.toHaveBeenCalled();
  });
  it("language model fails: tesseract's own promise never settles, ours does", async () => {
    createWorker.mockImplementation((_l, _o, opts) => {
      setTimeout(() => opts.errorHandler("Error: Network error while fetching eng.traineddata.gz"), 0);
      return new Promise(() => {});
    });
    expect(await readTextLines([line])).toBeNull();
  });
  it("a stalled download is given up on, and an engine arriving later is shut down", async () => {
    vi.useFakeTimers();
    const w = worker();
    let arrive = (_: unknown) => {};
    createWorker.mockReturnValue(new Promise((r) => (arrive = r)));
    const reading = readTextLines([line]);
    await vi.waitFor(() => expect(createWorker).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await reading).toBeNull();
    arrive(w);
    await vi.advanceTimersByTimeAsync(0);
    expect(w.terminate).toHaveBeenCalledOnce();
    expect(w.recognize).not.toHaveBeenCalled();
  });
  it("fetches the script of the installed tesseract.js version", () => {
    expect(READER_SCRIPT).toContain(`@v${tesseract.version}/`);
  });
});
