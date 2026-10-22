/** The three tools the Realtime model may call. Nothing else is exposed, and nothing here names another harness method. */
export const VOICE_TOOLS = [
  {
    type: 'function',
    name: 'delegate',
    description:
      'Hand a request to the Omnis harness, which plans and does the work. Pass the user\'s request in their words. Returns a task id.',
    parameters: {
      type: 'object',
      properties: { task_text: { type: 'string', description: 'What the user asked for.' } },
      required: ['task_text'],
      additionalProperties: false,
    },
  },
  {
    type: 'function',
    name: 'status',
    description: 'Short status of a task you delegated.',
    parameters: {
      type: 'object',
      properties: { task_id: { type: 'string' } },
      required: ['task_id'],
      additionalProperties: false,
    },
  },
  {
    type: 'function',
    name: 'cancel',
    description: 'Cancel a delegated task. Use when the user says stop or cancel.',
    parameters: {
      type: 'object',
      properties: { task_id: { type: 'string' } },
      required: ['task_id'],
      additionalProperties: false,
    },
  },
] as const

export type VoiceToolName = (typeof VOICE_TOOLS)[number]['name']
