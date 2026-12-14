import { buildGpuSelfCheck, type GpuSelfCheck } from "../../src/sim/gpu-self-check";

/** The state a correct driver leaves after the self-check's two steps: its identities and ages over the fixture. */
export function correctReadback(check: GpuSelfCheck): ArrayBuffer {
  const result = check.state.slice(0);
  const f = new Float32Array(result), u = new Uint32Array(result);
  for (let i = 0; i < check.capacity; i++) {
    u.set(check.identities.subarray(i * 4, i * 4 + 4), i * 16 + 12);
    f[i * 16 + 4] = check.ages[i];
  }
  return result;
}

/**
 * A fake `getBufferSubData` that answers the self-check's full-state readback as a correct driver would and
 * leaves the live count's 16-byte readbacks to `other`.
 */
export function selfCheckReadback(other?: (out: ArrayBufferView) => void): (...args: unknown[]) => void {
  return (_target, _offset, out) => {
    const view = out as ArrayBufferView;
    if (view.byteLength < 64 || view.byteLength % 64 !== 0) {
      other?.(view);
      return;
    }
    new Uint8Array(view.buffer, view.byteOffset, view.byteLength).set(new Uint8Array(correctReadback(buildGpuSelfCheck(view.byteLength / 64))));
  };
}
