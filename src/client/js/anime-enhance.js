// Anime4K 2x 画质增强渲染器（WebGPU）
// 基于 anime4k-webgpu 的 CNNx2M 管线把 <video> 帧实时超分到 2x 后画到 <canvas> 上。
// 只增强播放画面，不改变片源与下载文件。输入限制为 1080p 及以下（与片源规格一致）。
(function () {
  'use strict';

  const DISPLAY_SHADER = `
struct Vertex { @builtin(position) position: vec4f, @location(0) uv: vec2f }
@vertex fn vertex(@builtin(vertex_index) index: u32) -> Vertex {
  let positions = array<vec2f, 3>(vec2f(-1, -1), vec2f(3, -1), vec2f(-1, 3));
  let p = positions[index];
  return Vertex(vec4f(p, 0, 1), vec2f((p.x + 1) * 0.5, (1 - p.y) * 0.5));
}
@group(0) @binding(0) var imageSampler: sampler;
@group(0) @binding(1) var image: texture_2d<f32>;
@fragment fn fragment(input: Vertex) -> @location(0) vec4f {
  return vec4f(textureSample(image, imageSampler, input.uv).rgb, 1);
}`;

  // 把视频帧上传到 GPU 纹理；个别解码器不允许直接导入时退回 2D canvas 中转。
  function createFrameUploader(video, queue, texture, width, height) {
    let bridge = null;
    let bridgeCtx = null;
    return {
      get usesCanvas() { return !!bridge; },
      upload() {
        if (!bridge) {
          try {
            queue.copyExternalImageToTexture({ source: video }, { texture }, [width, height]);
            return;
          } catch (error) {
            // 个别解码器的帧无法直接导入 GPU，改用 2D canvas 中转一帧。
            bridge = new OffscreenCanvas(width, height);
            bridgeCtx = bridge.getContext('2d', { alpha: false });
            if (!bridgeCtx) throw new Error('此片源暂不支持画质增强；已恢复原画');
          }
        }
        bridgeCtx.drawImage(video, 0, 0, width, height);
        queue.copyExternalImageToTexture({ source: bridge }, { texture }, [width, height]);
      },
      dispose() {
        if (bridge) { bridge.width = 0; bridge.height = 0; }
        bridge = null;
        bridgeCtx = null;
      },
    };
  }

  async function createAnime4KRenderer(video, canvas, { onError } = {}) {
    if (!navigator.gpu) throw new Error('当前环境未开放 WebGPU，无法启用 Anime4K；已恢复原画');
    const lib = window['anime4k-webgpu'];
    if (!lib || !lib.CNNx2M) throw new Error('Anime4K 组件未加载完成，请稍后重试');
    const width = video.videoWidth;
    const height = video.videoHeight;
    if (!width || !height) throw new Error('视频画面尚未准备好，请稍后再开启 Anime4K');
    if (width * height > 1920 * 1080) throw new Error('Anime4K 2x 仅支持 1080p 及以下片源；已恢复原画');

    const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter) throw new Error('当前显卡无法启用 WebGPU；已恢复原画');
    const device = await adapter.requestDevice();

    let context = null;
    let uploader = null;
    let disposed = false;
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      try { uploader?.dispose(); } catch (_) { /* ignore */ }
      try { context?.unconfigure(); } catch (_) { /* ignore */ }
      try { device.destroy(); } catch (_) { /* ignore */ }
    };
    const report = (message) => { if (!disposed && onError) onError(new Error(message)); };
    device.lost.then((info) => report(`显卡增强已停止（${info.reason}）；已恢复原画`)).catch(() => {});
    device.addEventListener('uncapturederror', (event) => {
      event.preventDefault();
      report('显卡增强运算失败；已恢复原画');
    });

    try {
      context = canvas.getContext('webgpu');
      if (!context) throw new Error('无法创建增强画面；已恢复原画');
      device.pushErrorScope('validation');
      const input = device.createTexture({
        size: [width, height],
        format: 'rgba16float',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
      });
      uploader = createFrameUploader(video, device.queue, input, width, height);
      const anime = new lib.CNNx2M({ device, inputTexture: input });
      const output = anime.getOutputTexture();
      canvas.width = output.width;
      canvas.height = output.height;
      const format = navigator.gpu.getPreferredCanvasFormat();
      context.configure({ device, format, alphaMode: 'opaque' });
      const module = device.createShaderModule({ code: DISPLAY_SHADER });
      const pipeline = device.createRenderPipeline({
        layout: 'auto',
        vertex: { module, entryPoint: 'vertex' },
        fragment: { module, entryPoint: 'fragment', targets: [{ format }] },
        primitive: { topology: 'triangle-list' },
      });
      const bindings = device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: device.createSampler({ magFilter: 'linear', minFilter: 'linear' }) },
          { binding: 1, resource: output.createView() },
        ],
      });
      const validationError = await device.popErrorScope();
      if (validationError) throw new Error('当前显卡不支持 Anime4K 运算；已恢复原画');

      let lastFrameAt = -Infinity;
      let slowFrames = 0;
      return {
        dispose,
        async draw() {
          if (disposed || video.readyState < 2 || video.seeking) return false;
          if (video.videoWidth !== width || video.videoHeight !== height) {
            throw new Error('片源尺寸发生变化，请重新开启 Anime4K');
          }
          const started = performance.now();
          if (uploader.usesCanvas && !video.paused && started - lastFrameAt < 1000 / 30) return false;
          lastFrameAt = started;
          uploader.upload();
          const encoder = device.createCommandEncoder();
          anime.pass(encoder);
          const pass = encoder.beginRenderPass({
            colorAttachments: [{
              view: context.getCurrentTexture().createView(),
              clearValue: { r: 0, g: 0, b: 0, a: 1 },
              loadOp: 'clear',
              storeOp: 'store',
            }],
          });
          pass.setPipeline(pipeline);
          pass.setBindGroup(0, bindings);
          pass.draw(3);
          pass.end();
          device.queue.submit([encoder.finish()]);
          await device.queue.onSubmittedWorkDone();
          slowFrames = performance.now() - started > 150 ? slowFrames + 1 : 0;
          if (slowFrames >= 5) throw new Error('当前设备跑 Anime4K 太慢；已恢复原画');
          return !disposed;
        },
      };
    } catch (error) {
      dispose();
      throw error;
    }
  }

  window.AnimeEnhance = { createAnime4KRenderer };
})();
