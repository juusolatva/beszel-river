import { createGpuBackend } from "../src/gpu-backend";
import { GpuParticles } from "../src/sim/gpu-particles";
import { FlowField } from "../src/sim/noise";
import { runGpuSelfCheck } from "../src/sim/gpu-self-check";
import { StreamSet } from "../src/sim/streams";
import { mulberry32 } from "../src/util/math";
import { replayFrames } from "./fixtures/gpu-replay";

function assert(ok: boolean, message: string): void { if (!ok) throw new Error(message); }

function readState(gl: WebGL2RenderingContext, buffer: WebGLBuffer, bytes: number): Uint8Array {
  const out = new Uint8Array(bytes);
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.getBufferSubData(gl.ARRAY_BUFFER, 0, out);
  gl.bindBuffer(gl.ARRAY_BUFFER, null);
  return out;
}

/** Steps `gpu` through seeded frames with spawning on, as the page does, and returns its final state. */
function replay(gl: WebGL2RenderingContext, gpu: GpuParticles, steps: number): Uint8Array {
  const streams = new StreamSet(1, gpu.lifecycle.canRelease);
  const field = new FlowField(mulberry32(5));
  gpu.spawningEnabled = true;
  for (let i = 0; i < steps; i++) {
    if (i % 30 === 0) streams.apply(replayFrames[Math.min(2, i / 30)]);
    gpu.lifecycle.advanceTime(1 / 60);
    streams.update(Math.fround(1 / 60), 1.5);
    field.update(i / 60, 1.5);
    gpu.step(1 / 60, streams, field, 1.5);
  }
  return readState(gl, gpu.stateBuffer, gpu.capacity * gpu.stateStrideBytes);
}

/**
 * Real-shader checks of the startup self-check (`src/sim/gpu-self-check.ts`): it passes on this driver at
 * the page's pool sizes, leaves nothing behind (a simulation that ran it ends byte-identical to one that
 * did not, after the same steps), and fails when the free scan covers only its first row. Returns the
 * check's wall-clock time per pool size, which includes the GPU work it waits for.
 */
export function runGpuSelfCheckBrowserChecks(): { capacity: number; checkMs: number }[] {
  const gl = document.createElement("canvas").getContext("webgl2")!;
  assert(!!gl, "WebGL2 required");
  const timings: { capacity: number; checkMs: number }[] = [];
  try {
    for (const capacity of [100, 4000, 8000, 10000]) {
      const backend = createGpuBackend(gl, capacity, 42);
      timings.push({ capacity, checkMs: Math.round(backend.checkMs * 100) / 100 });
      const bytes = capacity * backend.particles.stateStrideBytes;
      for (const buffer of backend.particles.stateBuffers) {
        assert(readState(gl, buffer, bytes).every((byte) => byte === 0), `State left behind by the self-check at ${capacity}`);
      }
      backend.drawer.dispose();
      backend.particles.dispose();
    }

    // Same seed and inputs: with and without the check, the river must evolve identically.
    const checked = new GpuParticles(gl, 2500, 9);
    runGpuSelfCheck(checked);
    const fresh = new GpuParticles(gl, 2500, 9);
    try {
      const a = replay(gl, checked, 120), b = replay(gl, fresh, 120);
      let live = 0;
      for (let i = 0; i < a.length; i++) assert(a[i] === b[i], `Byte ${i} differs after the self-check`);
      for (let i = 0; i < 2500; i++) live += new Uint32Array(a.buffer)[i * 16 + 14];
      assert(live > 100, `Only ${live} particles after the replay`);
    } finally { checked.dispose(); fresh.dispose(); }

    // A scan that stops after its first row leaves later prefixes stale, which moves births.
    const faulty = new GpuParticles(gl, 1000, 42);
    try {
      const scan = (faulty as unknown as { scan: { scan(buffer: WebGLBuffer, count?: number): void; width: number } }).scan;
      const real = scan.scan.bind(scan);
      scan.scan = (buffer) => real(buffer, scan.width);
      let message = "";
      try { runGpuSelfCheck(faulty); } catch (error) { message = String(error); }
      assert(/GPU self-check failed: slot \d+ identity/.test(message), `A broken scan passed the self-check: ${message || "no error"}`);
    } finally { faulty.dispose(); }

    assert(gl.getError() === gl.NO_ERROR, "Self-check WebGL error");
  } finally {
    gl.getExtension("WEBGL_lose_context")?.loseContext();
  }
  return timings;
}
