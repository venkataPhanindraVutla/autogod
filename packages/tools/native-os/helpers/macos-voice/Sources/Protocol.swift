import Foundation

/// ADR-0009 appendix A, helper side. This file only parses and validates; it does no I/O.
///
/// Envelope (a clarification of appendix A, reported to the integrator): a command is
/// `{"id": <string>, "cmd": <name>, ...fields}`. A reply is `{"id", "ok": true, ...}`. An event is
/// `{"event": <name>, "id": <the command's id>, ...}`. A failure is the event
/// `{"event": "error", "id", "code", "message"}`; messages never carry transcript, reply text or audio.
typealias JObj = [String: Any]

struct CommandError: Error {
  let code: String
  let message: String
}

struct PersonaVoice {
  var id: String
  var strategy: String  // designed | instruct | kokoro | native
  var refVoice: String?
  var instruct: String?
  var kokoroVoice: String?
  var speed: Double
}

struct SpeakSegment {
  var text: String
  var neutral: Bool
}

struct SpeakRequest {
  var segments: [SpeakSegment]
  var persona: PersonaVoice
  var nativeVoice: String
  var volume: Float
}

enum VoiceCommand {
  case status
  case listenStart(engine: String, locale: String, glossary: [String])
  case listenStop
  case speak(SpeakRequest)
  case stop
  case voicesNative
  case personaPrepare(personaId: String, prompt: String)
  case modelsInstall(names: [String])
}

let maxSegments = 20
let maxSegmentChars = 2000
let maxGlossary = 200
let maxGlossaryChars = 60
let maxDesignPrompt = 400

func parseLine(_ line: String) -> JObj? {
  guard let data = line.data(using: .utf8),
    let value = try? JSONSerialization.jsonObject(with: data),
    let object = value as? JObj
  else { return nil }
  return object
}

func encodeLine(_ object: JObj) -> String {
  guard let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys, .withoutEscapingSlashes]),
    let text = String(data: data, encoding: .utf8)
  else { return "{\"event\":\"error\",\"code\":\"encode_failed\",\"message\":\"could not encode a message\"}" }
  return text
}

private func string(_ o: JObj, _ key: String) -> String? { o[key] as? String }

private func number(_ o: JObj, _ key: String) -> Double? {
  guard let n = o[key] as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() else { return nil }
  return n.doubleValue
}

/// Parses one command. Throws `CommandError` for anything out of contract; the caller reports it with
/// the command's id when one could be read.
func parseCommand(_ o: JObj) throws -> VoiceCommand {
  guard let name = string(o, "cmd") else { throw CommandError(code: "bad_command", message: "missing cmd") }
  switch name {
  case "status": return .status
  case "stop": return .stop
  case "listen.stop": return .listenStop
  case "voices.native": return .voicesNative
  case "listen.start":
    guard let engine = string(o, "engine"), engine == "apple" || engine == "parakeet" else {
      throw CommandError(code: "bad_request", message: "engine must be apple or parakeet")
    }
    let locale = string(o, "locale") ?? ""
    if locale.count > 35 { throw CommandError(code: "bad_request", message: "locale too long") }
    var glossary: [String] = []
    if let raw = o["glossary"] {
      guard let list = raw as? [Any], list.count <= maxGlossary else {
        throw CommandError(code: "bad_request", message: "glossary must be at most 200 strings")
      }
      for item in list {
        guard let text = item as? String, text.count <= maxGlossaryChars else {
          throw CommandError(code: "bad_request", message: "glossary entries must be strings of at most 60 characters")
        }
        glossary.append(text)
      }
    }
    return .listenStart(engine: engine, locale: locale, glossary: glossary)
  case "speak":
    return .speak(try parseSpeak(o))
  case "persona.prepare":
    guard let id = string(o, "persona_id"), isPersonaId(id) else {
      throw CommandError(code: "bad_request", message: "persona_id must be lowercase letters, digits, - or _")
    }
    guard let prompt = string(o, "design_prompt"), !prompt.trimmingCharacters(in: .whitespaces).isEmpty,
      prompt.count <= maxDesignPrompt
    else { throw CommandError(code: "bad_request", message: "design_prompt must be 1 to 400 characters") }
    return .personaPrepare(personaId: id, prompt: prompt)
  case "models.install":
    guard let list = o["names"] as? [Any], !list.isEmpty, list.count <= 20,
      let names = list as? [String], names.allSatisfy({ !$0.isEmpty && $0.count <= 80 })
    else { throw CommandError(code: "bad_request", message: "names must be a non-empty list of model names") }
    return .modelsInstall(names: names)
  default:
    throw CommandError(code: "bad_command", message: "unknown cmd")
  }
}

func isPersonaId(_ id: String) -> Bool {
  guard !id.isEmpty, id.count <= 64 else { return false }
  let allowed = Set("abcdefghijklmnopqrstuvwxyz0123456789-_")
  return id.allSatisfy { allowed.contains($0) } && id.first != "-" && id.first != "_"
}

private func parseSpeak(_ o: JObj) throws -> SpeakRequest {
  guard let rawSegments = o["segments"] as? [Any], !rawSegments.isEmpty, rawSegments.count <= maxSegments else {
    throw CommandError(code: "bad_request", message: "segments must be 1 to 20 items")
  }
  var segments: [SpeakSegment] = []
  for raw in rawSegments {
    guard let item = raw as? JObj, let text = string(item, "text"), !text.isEmpty, text.count <= maxSegmentChars,
      let register = string(item, "register"), register == "persona" || register == "neutral"
    else { throw CommandError(code: "bad_request", message: "each segment needs text (at most 2000 characters) and a register") }
    segments.append(SpeakSegment(text: text, neutral: register == "neutral"))
  }
  guard let p = o["persona"] as? JObj, let personaId = string(p, "id"), isPersonaId(personaId),
    let strategy = string(p, "strategy"), ["designed", "instruct", "kokoro", "native"].contains(strategy)
  else { throw CommandError(code: "bad_request", message: "persona needs an id and a strategy") }
  let speed = number(p, "speed") ?? 1.0
  guard speed >= 0.5, speed <= 2.0 else { throw CommandError(code: "bad_request", message: "speed must be between 0.5 and 2.0") }
  for key in ["ref_voice", "instruct", "kokoro_voice"] where p[key] != nil && !(p[key] is String) {
    throw CommandError(code: "bad_request", message: "\(key) must be a string")
  }
  let volume = number(o, "volume") ?? 1.0
  guard volume >= 0, volume <= 1 else { throw CommandError(code: "bad_request", message: "volume must be between 0 and 1") }
  let nativeVoice = string(o, "native_voice") ?? ""
  if nativeVoice.count > 200 { throw CommandError(code: "bad_request", message: "native_voice too long") }
  return SpeakRequest(
    segments: segments,
    persona: PersonaVoice(
      id: personaId, strategy: strategy, refVoice: string(p, "ref_voice"), instruct: string(p, "instruct"),
      kokoroVoice: string(p, "kokoro_voice"), speed: speed),
    nativeVoice: nativeVoice,
    volume: Float(volume))
}

/// The engine chain of a segment (requirement 4). Neutral segments never leave the native voice.
func engineChain(neutral: Bool, strategy: String) -> [String] {
  if neutral { return ["native"] }
  switch strategy {
  case "designed": return ["designed", "kokoro", "native"]
  case "instruct": return ["instruct", "kokoro", "native"]
  case "kokoro": return ["kokoro", "native"]
  default: return ["native"]
  }
}
