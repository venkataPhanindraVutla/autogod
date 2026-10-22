import { OmnisError } from '../../../../shared/src/index.js'

/**
 * The image engine behind media.image.edit (ADR-0010 §7): `sharp` (libvips) on macOS, Linux and
 * Windows, replacing `sips`. `sharp` is loaded on first use so a missing native binary makes this
 * one capability E_UNSUPPORTED instead of stopping the whole files-media server.
 */
export interface Dimensions {
  width: number
  height: number
}

export type PlannedOp =
  | { op: 'crop'; left: number; top: number; width: number; height: number }
  | { op: 'rotate'; degrees: 90 | 180 | 270 }
  | { op: 'resize'; width: number; height: number }
  | { op: 'flip'; direction: 'horizontal' | 'vertical' }
  | { op: 'grayscale' }

export interface ApplyRequest {
  source: string
  dest: string
  ops: readonly PlannedOp[]
  /** sharp format name: png, jpeg, tiff or gif. */
  format: string
  signal: AbortSignal | undefined
}

export interface ImageEngine {
  /** Pixel size of the file as stored. Throws E_UNSUPPORTED for anything that is not an image. */
  read(file: string, signal: AbortSignal | undefined): Promise<Dimensions>
  /** Applies the operations in order and writes `dest`. */
  apply(request: ApplyRequest): Promise<void>
}

type SharpFactory = typeof import('sharp')

let loaded: Promise<SharpFactory> | undefined

function loadSharp(): Promise<SharpFactory> {
  loaded ??= import('sharp').then(
    (module) => module.default,
    () => {
      loaded = undefined
      throw new OmnisError('E_UNSUPPORTED', 'the image engine (sharp) is not available on this system')
    },
  )
  return loaded
}

function unsupportedImage(): OmnisError {
  return new OmnisError('E_UNSUPPORTED', 'the image could not be read: the file is not an image the engine understands')
}

export function createSharpEngine(): ImageEngine {
  return {
    async read(file, signal) {
      if (signal?.aborted) throw new OmnisError('E_TIMEOUT', 'the image read was cancelled')
      const sharp = await loadSharp()
      try {
        const meta = await sharp(file).metadata()
        if (!meta.width || !meta.height) throw unsupportedImage()
        // EXIF orientations 5 to 8 swap the axes when displayed; the edit works on stored pixels.
        return { width: meta.width, height: meta.height }
      } catch (error) {
        if (error instanceof OmnisError) throw error
        throw unsupportedImage()
      }
    },
    async apply(request) {
      const sharp = await loadSharp()
      try {
        // Each step is materialised so the operations run in the order given: libvips would
        // otherwise reorder a crop that follows a rotate.
        let current: Buffer = await sharp(request.source).png({ compressionLevel: 1 }).toBuffer()
        for (const step of request.ops) {
          if (request.signal?.aborted) throw new OmnisError('E_TIMEOUT', 'the image edit was cancelled')
          let pipeline = sharp(current)
          switch (step.op) {
            case 'crop':
              pipeline = pipeline.extract({ left: step.left, top: step.top, width: step.width, height: step.height })
              break
            case 'rotate':
              pipeline = pipeline.rotate(step.degrees)
              break
            case 'resize':
              pipeline = pipeline.resize(step.width, step.height, { fit: 'fill' })
              break
            case 'flip':
              pipeline = step.direction === 'horizontal' ? pipeline.flop() : pipeline.flip()
              break
            case 'grayscale':
              pipeline = pipeline.grayscale()
              break
          }
          current = await pipeline.png({ compressionLevel: 1 }).toBuffer()
        }
        await sharp(current).toFormat(request.format as 'png').toFile(request.dest)
      } catch (error) {
        if (error instanceof OmnisError) throw error
        throw new OmnisError('E_UNSUPPORTED', 'the image engine could not apply the edit')
      }
    },
  }
}
