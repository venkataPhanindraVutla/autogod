export * from './ax/index.js'
export * from './vision/index.js'
export * from './input-lock/index.js'
export type { GuiHelper, GuiTool, GuiToolContext } from './helper.js'

/** Helper methods the integrator adds to the Swift dispatch (one `guiDispatch` line). */
export const GUI_HELPER_METHODS = [
  'gui.ax.find',
  'gui.ax.press',
  'gui.ax.set_value',
  'gui.ax.read_value',
  'gui.vision.screenshot',
  'gui.vision.click',
  'gui.vision.type',
  'gui.vision.key',
  'gui.vision.scroll',
  'gui.input.count',
] as const
