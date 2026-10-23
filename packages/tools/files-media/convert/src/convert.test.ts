import { mkdtemp, mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ToolResultSchema } from '../../../../capability-spec/src/index.js'
import { createLogger, OmnisError } from '../../../../shared/src/index.js'
import type { ToolContext } from '../../../../shared/src/index.js'
import { undoConversion } from './index.js'
import { createConvertAvTool } from './av-tool.js'
import { createConvertDocTool } from './doc-tool.js'
import { FIDELITY_FIXTURES } from './fidelity.js'
import { buildFfmpegArgs } from './ffmpeg-args.js'
import { createConvertImageTool } from './image-tool.js'
import { AvArgsSchema } from './schema.js'
import { createSpawnDocAdapter } from './spawn.js'
import type { AvAdapter, DocAdapter, ImageAdapter } from './spawn.js'

const SOURCE = 'FIDELITY-SOURCE-BODY'
const OUTPUT = 'FIXTURE-OUTPUT-MARKER'
const dirs: string[] = []

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('files.convert.doc', () => {
  it('declares tier, dry_run, idempotency, and both rungs', () => {
    const tool = createConvertDocTool({ adapter: unusedDoc() })
    expect(tool.tier).toBe(1)
    expect(tool.dry_run).toBe(true)
    expect(tool.idempotency_key).toBe('files.convert.doc')
    expect(tool.rungs).toEqual(['T0', 'T2'])
    expect(tool.tier_escalation).toEqual([{ trigger: 'path_outside_root', raise_to: 3 }])
  })

  it('fidelity fixtures pass', async () => {
    const lines: string[] = []
    const harness = recordingDoc()
    const dir = await tempDir()
    const tool = createConvertDocTool({
      adapter: harness.adapter,
      logger: createLogger((line) => lines.push(line)),
      roots: [dir],
    })
    for (const fixture of FIDELITY_FIXTURES) {
      const input = path.join(dir, `${fixture.name}${ext(fixture.from)}`)
      const output = path.join(dir, `${fixture.name}${ext(fixture.to)}`)
      await writeFile(input, SOURCE)
      const dry = ToolResultSchema.parse(
        await tool.run({ source: input, dest: output, from: fixture.from, to: fixture.to }, preview(fixture.name)),
      )
      expect(dry.ok).toBe(true)
      expect(dry.dry_run).toBe(true)
      expect(dry.after).toMatchObject({ engine: fixture.engine, rung: fixture.rung, from: fixture.from, to: fixture.to })
      const argv = (dry.after as { argv: string[] }).argv
      if (fixture.engine === 'libreoffice') {
        expect(argv).toContain('--headless')
        expect(argv).toContain('pdf:writer_pdf_Export')
        expect(argv).not.toContain('--from')
      } else {
        expect(argv.slice(0, 4)).toEqual(['--from', pandocFrom(fixture.from), '--to', pandocTo(fixture.to)])
        expect(argv).not.toContain('pdf:writer_pdf_Export')
      }
      await expect(stat(output)).rejects.toThrow()
      const live = ToolResultSchema.parse(
        await tool.run({ source: input, dest: output, from: fixture.from, to: fixture.to }, apply(fixture.name)),
      )
      expect(live.ok).toBe(true)
      expect(live.undo_handle).toEqual(expect.any(String))
      expect(await readFile(output, 'utf8')).toBe(OUTPUT)
      expect(JSON.stringify(live)).not.toContain(SOURCE)
      expect(JSON.stringify(live)).not.toContain(OUTPUT)
      expect(harness.calls.at(-1)?.engine).toBe(fixture.engine)
    }
    expect(lines.join('\n')).not.toContain(SOURCE)
    expect(lines.join('\n')).not.toContain(OUTPUT)
    expect(harness.calls.filter((call) => call.engine === 'libreoffice')).toHaveLength(1)
  })

  it('returns E_UNSUPPORTED for a document pair outside the fixtures', async () => {
    const harness = recordingDoc()
    const tool = createConvertDocTool({ adapter: harness.adapter })
    const result = await tool.run(
      { source: '/tmp/omnis-t112-in.pdf', dest: '/tmp/omnis-t112-out.docx', from: 'pdf', to: 'docx' },
      apply('pdf-docx'),
    )
    expect(result.error).toEqual({
      code: 'E_UNSUPPORTED',
      explanation: 'conversion from pdf to docx is not supported',
    })
    expect(harness.calls).toEqual([])
  })

  it('does not replace LibreOffice with pandoc when DOCX to PDF is refused', async () => {
    const calls: string[] = []
    const dir = await tempDir()
    const tool = createConvertDocTool({
      adapter: {
        run(plan) {
          calls.push(plan.engine)
          return Promise.reject(new OmnisError('E_DENIED', 'LibreOffice refused the conversion'))
        },
      },
      roots: [dir],
    })
    const input = path.join(dir, 'draft.docx')
    const output = path.join(dir, 'draft.pdf')
    await writeFile(input, SOURCE)
    const result = await tool.run({ source: input, dest: output, from: 'docx', to: 'pdf' }, apply('denied-docx'))
    expect(result.error?.code).toBe('E_DENIED')
    expect(calls).toEqual(['libreoffice'])
    await expect(stat(output)).rejects.toThrow()
    expect(JSON.stringify(result)).not.toContain(SOURCE)
  })

  it('An output path outside the granted root returns E_DENIED and the outside file is not created.', async () => {
    const harness = recordingDoc()
    const inside = await tempDir()
    const outside = await tempDir()
    const source = path.join(inside, 'note.md')
    const dest = path.join(outside, 'out.pdf')
    await writeFile(source, SOURCE)
    const tool = createConvertDocTool({ adapter: harness.adapter, roots: [inside] })
    const result = await tool.run({ source, dest, from: 'md', to: 'pdf' }, apply('outside-output'))
    expect(result.error?.code).toBe('E_DENIED')
    expect(harness.calls).toEqual([])
    await expect(stat(dest)).rejects.toThrow()
  })
})

describe('files.convert.image', () => {
  it('declares a reversible image conversion', () => {
    const tool = createConvertImageTool({ adapter: imageAdapter({ vips: true }) })
    expect(tool.id).toBe('files.convert.image')
    expect(tool.tier).toBe(1)
    expect(tool.dry_run).toBe(true)
    expect(tool.rungs).toEqual(['T0'])
    expect(tool.args.toJSONSchema()).toMatchObject({ additionalProperties: false })
  })

  it('returns E_UNSUPPORTED when writing SVG', async () => {
    const harness = imageAdapter({ vips: true })
    const tool = createConvertImageTool({ adapter: harness })
    const result = await tool.run(
      { source: '/tmp/omnis-t112.png', dest: '/tmp/omnis-t112.svg', from: 'png', to: 'svg' },
      apply('svg'),
    )
    expect(result.error).toEqual({ code: 'E_UNSUPPORTED', explanation: 'writing SVG is unsupported' })
    expect(harness.runs).toEqual([])
  })

  it('uses ImageMagick only when libvips is not installed', async () => {
    const dir = await tempDir()
    const input = path.join(dir, 'shot.webp')
    const output = path.join(dir, 'shot.png')
    await writeFile(input, SOURCE)
    const missing = imageAdapter({ vips: false, magick: false })
    const missingTool = createConvertImageTool({ adapter: missing, roots: [dir] })
    const failed = await missingTool.run({ source: input, dest: output, from: 'webp', to: 'png' }, apply('no-engine'))
    expect(failed.error?.code).toBe('E_UNSUPPORTED')
    expect(missing.runs).toEqual([])

    const fallback = imageAdapter({ vips: false, magick: true })
    const tool = createConvertImageTool({ adapter: fallback, roots: [dir] })
    const dry = await tool.run(
      { source: input, dest: output, from: 'webp', to: 'png', resize: { width: 1920, height: 1080, fit: 'contain' } },
      preview('resize'),
    )
    expect(dry.dry_run).toBe(true)
    expect(dry.after).toMatchObject({ engine: 'magick' })
    expect((dry.after as { argv: string[] }).argv).toContain('1920x1080')
    expect(fallback.runs).toEqual([])
    await expect(stat(output)).rejects.toThrow()
    const live = await tool.run(
      { source: input, dest: output, from: 'webp', to: 'png', resize: { width: 1920, height: 1080, fit: 'force' } },
      apply('resize-live'),
    )
    expect(live.ok).toBe(true)
    expect(fallback.runs).toEqual(['magick'])
    expect(JSON.stringify(live)).not.toContain(SOURCE)
  })

  it('does not hide a libvips failure behind ImageMagick', async () => {
    const dir = await tempDir()
    const input = path.join(dir, 'shot.png')
    const output = path.join(dir, 'shot.jpg')
    await writeFile(input, SOURCE)
    const harness = imageAdapter({ vips: true, fail: 'E_DENIED' })
    const tool = createConvertImageTool({ adapter: harness, roots: [dir] })
    const result = await tool.run({ source: input, dest: output, from: 'png', to: 'jpg', quality: 80 }, apply('vips-denied'))
    expect(result.error?.code).toBe('E_DENIED')
    expect(harness.runs).toEqual(['vips'])
  })
})

describe('files.convert.av trim, audio and fade (T-114)', () => {
  async function setup() {
    const dir = await tempDir()
    const input = path.join(dir, 'raw.mov')
    const music = path.join(dir, 'song.mp3')
    await writeFile(input, SOURCE)
    await writeFile(music, 'MP3')
    const base = {
      source: input,
      dest: path.join(dir, 'post.mp4'),
      from: 'mov' as const,
      mode: 'transcode' as const,
      container: 'mp4' as const,
      video_codec: 'libx264' as const,
      audio_codec: 'aac' as const,
      width: 1080,
      height: 1920,
      trim: { start_s: 2, duration_s: 10 },
    }
    return { dir, input, music, base }
  }

  it('trim and audio replace build typed argv and produce the planned properties', async () => {
    const { dir, music, base } = await setup()
    const harness = recordingAv(probeJson({ duration: '10.02' }))
    const tool = createConvertAvTool({ adapter: harness.adapter, roots: [dir] })
    const args = { ...base, audio: { replace_with: music }, fade: { in_s: 1, out_s: 2 } }
    const dry = await tool.run(args, preview('trim-dry'))
    expect(dry.ok).toBe(true)
    const after = dry.after as { argv: string[]; planned: unknown }
    expect(after.planned).toEqual({ duration_s: 10, width: 1080, height: 1920, audio_streams: 1 })
    expect(after.argv).toEqual(expect.arrayContaining(['-ss', '2', '-t', '10', '-map', '1:a:0', '-shortest']))
    expect(after.argv).toContain('fade=t=in:st=0:d=1,fade=t=out:st=8:d=2')
    expect(after.argv).toContain('afade=t=in:st=0:d=1,afade=t=out:st=8:d=2')
    expect(after.argv.filter((part) => part === '-i')).toHaveLength(2)
    expect(harness.calls).toEqual([])
    const live = await tool.run(args, apply('trim-live'))
    expect(live.ok).toBe(true)
    expect(harness.calls).toHaveLength(1)
    expect(harness.probes[0]).toContain('json')
  })

  it('audio mix adds the second input with a gain filter and one audio stream', async () => {
    const { dir, music, base } = await setup()
    const harness = recordingAv(probeJson())
    const tool = createConvertAvTool({ adapter: harness.adapter, roots: [dir] })
    const dry = await tool.run({ ...base, audio: { mix_with: music, gain_db: -12 } }, preview('mix'))
    const argv = (dry.after as { argv: string[] }).argv
    expect(argv.find((part) => part.includes('volume=-12dB'))).toContain('amix=inputs=2')
    expect(argv).toEqual(expect.arrayContaining(['-map', '[aout]']))
    expect((await tool.run({ ...base, audio: { mix_with: music, gain_db: -12 } }, apply('mix-live'))).ok).toBe(true)
  })

  it('end_s is accepted in place of duration_s; free-form and conflicting fields are rejected', () => {
    const base = { source: '/a.mov', dest: '/b.mp4', from: 'mov', mode: 'transcode', container: 'mp4', video_codec: 'libx264' }
    const parsed = AvArgsSchema.parse({ ...base, trim: { start_s: 1, end_s: 6 } })
    expect(buildFfmpegArgs(parsed)).toEqual(expect.arrayContaining(['-ss', '1', '-t', '5']))
    expect(AvArgsSchema.safeParse({ ...base, trim: { start_s: 1, end_s: 6, duration_s: 5 } }).success).toBe(false)
    expect(AvArgsSchema.safeParse({ ...base, trim: { start_s: 1 } }).success).toBe(false)
    expect(AvArgsSchema.safeParse({ ...base, trim: { start_s: 1, duration_s: 5, flags: '-x' } }).success).toBe(false)
    expect(AvArgsSchema.safeParse({ ...base, audio: { replace_with: '/m.mp3', mix_with: '/n.mp3' } }).success).toBe(false)
    expect(AvArgsSchema.safeParse({ ...base, fade: { out_s: 2 } }).success).toBe(false)
  })

  it('an audio path outside the granted roots is E_DENIED and nothing runs', async () => {
    const { dir, base } = await setup()
    const outside = await tempDir()
    const stray = path.join(outside, 'song.mp3')
    await writeFile(stray, 'MP3')
    const harness = recordingAv()
    const tool = createConvertAvTool({ adapter: harness.adapter, roots: [dir] })
    for (const audio of [{ replace_with: stray }, { mix_with: stray, gain_db: -6 }]) {
      const result = await tool.run({ ...base, audio }, apply(`deny-${Object.keys(audio)[0]}`))
      expect(result.error?.code).toBe('E_DENIED')
    }
    expect(harness.calls).toEqual([])
  })

  it('a read-back mismatch is E_PARTIAL with an undo handle', async () => {
    const { dir, music, base } = await setup()
    for (const [label, probe] of [
      ['duration', probeJson({ duration: '15' })],
      ['resolution', probeJson({ width: 720, height: 1280 })],
      ['audio', probeJson({ audio: 2 })],
      ['unreadable', 'not json'],
    ] as const) {
      const harness = recordingAv(probe)
      const tool = createConvertAvTool({ adapter: harness.adapter, roots: [dir] })
      const result = await tool.run({ ...base, audio: { replace_with: music } }, apply(`mismatch-${label}`))
      expect(result.error?.code, label).toBe('E_PARTIAL')
      expect(result.undo_handle, label).toBeTruthy()
    }
  })
})

describe('files.convert.av', () => {
  it('Ffmpeg args built from schema, not free text', async () => {
    const dir = await tempDir()
    const input = path.join(dir, 'clip.mov')
    const output = path.join(dir, 'clip.mp4')
    await writeFile(input, SOURCE)
    const args = {
      source: input,
      dest: output,
      from: 'mov' as const,
      mode: 'transcode' as const,
      container: 'mp4' as const,
      video_codec: 'libx264' as const,
      audio_codec: 'aac' as const,
      video_bitrate_kbps: 4000,
      audio_bitrate_kbps: 192,
      fps: 30,
      width: 1920,
      height: 1080,
      hwaccel: 'videotoolbox' as const,
    }
    expect(AvArgsSchema.safeParse({ ...args, ffmpeg_args: '-vf scale=2' }).success).toBe(false)
    expect(AvArgsSchema.safeParse({ ...args, video_codec: '-vf scale=2' }).success).toBe(false)
    const schema = AvArgsSchema.toJSONSchema()
    expect(schema).toMatchObject({ additionalProperties: false })
    expect(schema.properties).not.toHaveProperty('ffmpeg_args')
    const expected = [
      '-hide_banner',
      '-nostdin',
      '-hwaccel',
      'videotoolbox',
      '-i',
      input,
      '-c:v',
      'libx264',
      '-r',
      '30',
      '-s',
      '1920x1080',
      '-b:v',
      '4000k',
      '-c:a',
      'aac',
      '-b:a',
      '192k',
      '-y',
      output,
    ]
    expect(buildFfmpegArgs(AvArgsSchema.parse(args))).toEqual(expected)
    const realInput = await realpath(input)
    const realOutput = path.join(await realpath(path.dirname(output)), path.basename(output))
    const confined = expected.map((part) => {
      if (part === input) return realInput
      if (part === output) return realOutput
      return part
    })
    const harness = recordingAv()
    const lines: string[] = []
    const tool = createConvertAvTool({
      adapter: harness.adapter,
      logger: createLogger((line) => lines.push(line)),
      roots: [dir],
    })
    const dry = await tool.run(args, preview('ffmpeg'))
    expect(dry.dry_run).toBe(true)
    expect(dry.after).toMatchObject({ argv: confined })
    expect(harness.calls).toEqual([])
    await expect(stat(output)).rejects.toThrow()
    const live = await tool.run(args, apply('ffmpeg'))
    expect(live.ok).toBe(true)
    expect(harness.calls).toEqual([confined])
    expect(JSON.stringify(live)).not.toContain(SOURCE)
    expect(lines.join('\n')).not.toContain(SOURCE)

    const audioOut = path.join(dir, 'clip.mp3')
    const audio = {
      source: input,
      dest: audioOut,
      from: 'mov' as const,
      mode: 'extract_audio' as const,
      container: 'mp3' as const,
      audio_codec: 'libmp3lame' as const,
      audio_bitrate_kbps: 192,
    }
    expect(AvArgsSchema.safeParse({ ...audio, video_codec: 'libx264' }).success).toBe(false)
    const audioArgs = buildFfmpegArgs(AvArgsSchema.parse(audio))
    expect(audioArgs).toContain('-vn')
    expect(audioArgs).not.toContain('-c:v')
    expect(audioArgs).not.toContain('-vf')
  })

  it('returns E_TIMEOUT when conversion is aborted', async () => {
    const harness = recordingAv()
    const tool = createConvertAvTool({ adapter: harness.adapter })
    const controller = new AbortController()
    controller.abort()
    const result = await tool.run(
      {
        source: '/tmp/omnis-t112-clip.mov',
        dest: '/tmp/omnis-t112-clip.mp4',
        from: 'mov',
        mode: 'transcode',
        container: 'mp4',
        video_codec: 'libx264',
      },
      { dryRun: false, idempotencyKey: 'abort', signal: controller.signal },
    )
    expect(result.error?.code).toBe('E_TIMEOUT')
    expect(harness.calls).toEqual([])
  })

  it('undo removes the converted file', async () => {
    const dir = await tempDir()
    const input = path.join(dir, 'clip.mov')
    const output = path.join(dir, 'clip.mp4')
    await writeFile(input, SOURCE)
    const tool = createConvertAvTool({ adapter: recordingAv().adapter, roots: [dir] })
    const result = await tool.run(
      {
        source: input,
        dest: output,
        from: 'mov',
        mode: 'transcode',
        container: 'mp4',
        video_codec: 'libx264',
      },
      apply('undo-av'),
    )
    expect(await readFile(output, 'utf8')).toBe(OUTPUT)
    const undone = await undoConversion(String(result.undo_handle))
    expect(undone.ok).toBe(true)
    await expect(stat(output)).rejects.toThrow()
  })
})

describe('converter spawn adapter', () => {
  it('renames the LibreOffice product onto the requested output', async () => {
    const dir = await tempDir()
    const produced = path.join(dir, 'Draft.pdf')
    const output = path.join(dir, 'final.pdf')
    const adapter = createSpawnDocAdapter({
      async run() {
        await writeFile(produced, OUTPUT)
        return { status: 0 }
      },
    })
    await adapter.run(
      {
        engine: 'libreoffice',
        command: 'soffice',
        rung: 'T2',
        argv: ['--headless'],
        output,
        produced,
      },
      undefined,
    )
    expect(await readFile(output, 'utf8')).toBe(OUTPUT)
    await expect(stat(produced)).rejects.toThrow()
  })

  it('reports a missing converter as E_UNSUPPORTED', async () => {
    const { createSpawnImageAdapter } = await import('./spawn.js')
    const adapter = createSpawnImageAdapter({
      run() {
        return Promise.reject(new OmnisError('E_UNSUPPORTED', 'vips is not installed'))
      },
    })
    await expect(adapter.available('vips', undefined)).resolves.toBe(false)
  })
})

function ext(format: string): string {
  if (format === 'md') return '.md'
  if (format === 'html') return '.html'
  if (format === 'txt') return '.txt'
  if (format === 'docx') return '.docx'
  return '.pdf'
}

function pandocFrom(format: string): string {
  if (format === 'md') return 'markdown'
  // Pandoc has no plain reader.
  if (format === 'txt') return 'commonmark+hard_line_breaks'
  return format
}

function pandocTo(format: string): string {
  if (format === 'md') return 'markdown'
  if (format === 'txt') return 'plain'
  return format
}

function preview(key: string): ToolContext {
  return { dryRun: true, idempotencyKey: key, signal: undefined }
}

function apply(key: string): ToolContext {
  return { dryRun: false, idempotencyKey: key, signal: undefined }
}

function unusedDoc(): DocAdapter {
  return {
    run() {
      return Promise.reject(new Error('doc adapter should not run'))
    },
  }
}

function recordingDoc(): { adapter: DocAdapter; calls: { engine: string; argv: string[] }[] } {
  const calls: { engine: string; argv: string[] }[] = []
  return {
    calls,
    adapter: {
      async run(plan) {
        calls.push({ engine: plan.engine, argv: plan.argv })
        await mkdir(path.dirname(plan.output), { recursive: true })
        await writeFile(plan.output, OUTPUT)
      },
    },
  }
}

function imageAdapter(options: { vips: boolean; magick?: boolean; fail?: 'E_DENIED' }): ImageAdapter & { runs: string[] } {
  const runs: string[] = []
  return {
    runs,
    available(engine) {
      if (engine === 'vips') return Promise.resolve(options.vips)
      return Promise.resolve(options.magick ?? false)
    },
    async run(engine, argv) {
      runs.push(engine)
      if (options.fail && engine === 'vips') throw new OmnisError(options.fail, 'libvips refused the image')
      const output = argv.at(-1)
      if (!output || output.includes('[')) return
      await mkdir(path.dirname(output), { recursive: true })
      await writeFile(output, OUTPUT)
    },
  }
}

function probeJson(over: { duration?: string; width?: number; height?: number; audio?: number } = {}): string {
  const audio = Array.from({ length: over.audio ?? 1 }, () => ({ codec_type: 'audio', codec_name: 'aac' }))
  return JSON.stringify({
    streams: [{ codec_type: 'video', codec_name: 'h264', width: over.width ?? 1080, height: over.height ?? 1920 }, ...audio],
    format: { duration: over.duration ?? '10.000000' },
  })
}

function recordingAv(probeOutput: string = probeJson({ width: 1920, height: 1080 })): {
  adapter: AvAdapter
  calls: string[][]
  probes: string[][]
} {
  const calls: string[][] = []
  const probes: string[][] = []
  return {
    calls,
    probes,
    adapter: {
      async probe(argv) {
        probes.push(argv)
        return probeOutput
      },
      async run(argv) {
        calls.push(argv)
        const output = argv.at(-1)
        if (!output) throw new Error('missing output')
        await mkdir(path.dirname(output), { recursive: true })
        await writeFile(output, OUTPUT)
      },
    },
  }
}

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'omnis-t112-convert-'))
  dirs.push(dir)
  return dir
}
