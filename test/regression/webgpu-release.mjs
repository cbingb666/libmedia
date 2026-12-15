import { classSource, evaluate, getClass, readSource, ts } from './helpers/source.mjs'
import { test } from './helpers/test.mjs'
import assert from 'node:assert/strict'

function methods(file, name, parent = '') {
  const source = readSource(file)
  const names = getClass(source, name).members.filter(ts.isMethodDeclaration).map((m) => m.name.getText(source))
  return classSource(file, name, names, name + parent)
}

const { Renderer, Pipeline } = evaluate(`
  ${classSource('avrender/src/image/ImageRender.ts', 'ImageRender', ['destroy'])}
  ${classSource('avrender/src/image/WebGPURender.ts', 'WebGPURender', ['destroy', 'clear'], 'WebGPURender extends ImageRender')}
  ${methods('avrender/src/image/WebGPUExternalRender.ts', 'WebGPUExternalRender', ' extends WebGPURender')}
  ${methods('avpipeline/src/VideoRenderPipeline.ts', 'VideoRenderPipeline')}
  return { Renderer: WebGPUExternalRender, Pipeline: VideoRenderPipeline }
`, { logger: { debug() {}, warn() {} }, isPointer: () => false, isAlphaVideoFrame: (frame) => !!frame.alpha })

function frame() {
  return {
    closed: false,
    clone: frame,
    close() {
      assert.equal(this.closed, false)
      this.closed = true
    }
  }
}

function fixture() {
  const render = new Renderer()
  const imported = []
  const events = []
  const done = Promise.withResolvers()
  render.checkFrame = () => {}
  render.hdrMetadataBuffer = { size: 16, destroy() {} }
  render.renderPipeline = { getBindGroupLayout() {} }
  render.context = {
    getCurrentTexture: () => ({ createView() {}, destroy() {} }),
    unconfigure: () => events.push('unconfigure')
  }
  render.device = {
    importExternalTexture: ({ source }) => imported.push(source),
    createBindGroup() {},
    createCommandEncoder: () => ({
      beginRenderPass: () => ({ setPipeline() {}, setBindGroup() {}, setVertexBuffer() {}, draw() {}, end() {} }),
      finish() {}
    }),
    queue: {
      submit() {
        assert.ok(imported.every((source) => !source.closed))
        events.push('submit')
      },
      onSubmittedWorkDone() {
        events.push('wait')
        return done.promise
      }
    },
    destroy: () => events.push('destroy')
  }
  return { render, imported, events, done }
}

test('submitted external textures expire without closing the frames held for paused redraw', () => {
  const { render, imported, events } = fixture()
  const color = frame()
  const alpha = frame()
  render.render(color, alpha)
  assert.equal(imported.length, 2)
  assert.ok(imported.every((source) => source.closed))
  assert.equal(color.closed || alpha.closed, false)
  assert.deepEqual(events, ['submit'])
})

test('encoding errors release external texture sources', () => {
  const { render, imported } = fixture()
  render.device.createBindGroup = () => {
    throw new Error('encode')
  }
  const color = frame()
  assert.throws(() => render.render(color), /encode/)
  assert.equal(imported[0].closed, true)
  assert.equal(color.closed, false)
})

test('unregister waits for GPU work before releasing the device and returning to the worker owner', async () => {
  const { render, events, done } = fixture()
  const pipeline = new Pipeline()
  const port = { destroy() {} }
  const task = { render, renderRedyed: true, leftIPCPort: port, controlIPCPort: port, backFrame: frame() }
  pipeline.tasks = new Map([['video', task]])
  render.render(task.backFrame)
  const stopped = pipeline.unregisterTask('video').then(() => events.push('stopped'))
  await Promise.resolve()
  assert.deepEqual(events, ['submit', 'unconfigure', 'wait'])
  done.resolve()
  await stopped
  assert.deepEqual(events.slice(-2), ['destroy', 'stopped'])
  assert.equal(pipeline.tasks.size, 0)
})

test('a rejected queue completion still releases the device', async () => {
  const { render, events, done } = fixture()
  const pending = render.destroy()
  assert.ok(events.includes('wait'))
  done.reject(new Error('lost'))
  await pending
  assert.equal(events.at(-1), 'destroy')
})

test('unregister also waits for the device retired by a canvas replacement', async () => {
  const old = fixture()
  const current = fixture()
  const pipeline = new Pipeline()
  const port = { destroy() {} }
  const task = { render: old.render, leftIPCPort: port, controlIPCPort: port, backFrame: frame() }
  pipeline.tasks = new Map([['video', task]])
  old.render.render(task.backFrame)
  await pipeline.updateCanvas('video', {})
  assert.equal(task.backFrame.closed, false)
  task.render = current.render
  current.render.render(task.backFrame)
  const stopped = pipeline.unregisterTask('video').then(() => old.events.push('stopped'))
  current.done.resolve()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(current.events.at(-1), 'destroy')
  assert.equal(old.events.at(-1), 'wait')
  old.done.resolve()
  await stopped
  assert.deepEqual(old.events.slice(-2), ['destroy', 'stopped'])
})
