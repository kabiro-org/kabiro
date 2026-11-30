import type { MatchingTranslations } from "../../types";
import type { voiceEn } from "../en/voice";

export const voiceDe: MatchingTranslations<typeof voiceEn> = {
  ariaInput: "Spracheingabe",
  ariaRecordingControls: "Steuerung für Sprachaufnahme",
  ariaCancel: "Spracheingabe abbrechen",
  ariaStopAndTranscribe: "Aufnahme beenden und transkribieren",
  ariaLiveTranscript: "Live-Sprachtranskript",
  titleStream: "Mit Live-Sprachstreaming diktieren",
  titleCluster: "Mit Server-Spracherkennung diktieren",
  titleBrowser: "Mit Browser-Spracheingabe diktieren",
  cancelTitle: "Abbrechen (Esc)",
  doneTitle: "Fertig",
  connecting: "Verbindet…",
  listening: "Hört zu…",
  transcribing: "Transkribiert…",
  slashLabel: "Per Sprache diktieren",
  contextHintDefault: "Softwareentwicklung, Tickets, Code, UI, API, QA",
  contextHintProject: "{{ project }} Softwareentwicklung, Tickets, Code, UI, API, QA",

  // Errors
  errPermissionDenied: "Der Mikrofonzugriff wurde verweigert.",
  errNoMicrophone: "Kein Mikrofon gefunden.",
  errMicAccess: "Auf das Mikrofon konnte nicht zugegriffen werden.",
  errNoSpeech: "Es wurde keine Sprache erkannt.",
  errBrowserUnavailable:
    "Die Browser-Spracheingabe ist hier derzeit nicht verfügbar. Bitte den Administrator, die Server-Spracherkennung zu aktivieren.",
  errStoppedUnexpectedly: "Die Spracheingabe wurde unerwartet beendet.",
  errCouldNotStart: "Die Spracheingabe konnte nicht gestartet werden.",
  errClipTooLarge: "Die Aufnahme ist zu groß. Bitte halte Aufnahmen unter 3 Minuten.",
  errCouldNotTranscribe: "Audio konnte nicht transkribiert werden.",
  errServiceUnreachable: "Der Spracherkennungsdienst ist nicht erreichbar.",
  errNotConfigured:
    "Die Server-Spracherkennung ist auf dieser Installation nicht aktiviert. Konfiguriere Voice in Helm oder nutze die Browser-Spracheingabe.",
  errQueueFull:
    "Die Spracherkennungs-Warteschlange ist voll. Bitte warte kurz und versuche es erneut.",
  errQueueTimeout: "Zeitüberschreitung beim Warten in der Spracherkennungs-Warteschlange.",
  errStreamBusy: "Zu viele aktive Sprachstreams. Bitte warte kurz und versuche es erneut.",
  errStreamTimeout: "Der Sprachstream hat die maximale Dauer erreicht.",
  errStreamDisconnected: "Die Live-Sprachverbindung wurde getrennt.",
  errInvalidAudio: "Der Spracherkennungsdienst konnte den Audioclip nicht verarbeiten.",
};
