import type { MatchingTranslations } from "../../types";
import type { knowledgeEn } from "../en/knowledge";

export const knowledgeDe: MatchingTranslations<typeof knowledgeEn> = {
  // Wiki workspace & navigation
  wikiBrowsePages: "Wiki-Seiten durchsuchen",
  wikiPages: "Seiten",
  wikiNavigation: "Wiki-Navigation",
  wikiNavigationWidth: "Breite der Wiki-Navigation",
  wikiPageUnavailable:
    "Diese Wiki-Seite ist nicht verfügbar. Sie wurde möglicherweise archiviert oder umbenannt.",
  wikiStorageUnavailable:
    "Der Browser-Speicher ist nicht verfügbar. Lass diese Seite geöffnet, bis sie gespeichert ist.",
  wikiSaveFailed: "Deine Änderungen konnten nicht gespeichert werden.",
  wikiValidationTitleRequired: "Titel erforderlich, um zu speichern.",
  wikiValidationBodyRequired: "Seiteninhalt erforderlich, um zu speichern.",
  wikiValidationTitleAndBodyRequired: "Titel und Inhalt erforderlich, um zu speichern.",

  // Wiki page organization
  wikiPageUpdateFailed: "Seite konnte nicht aktualisiert werden.",
  wikiOrganizePage: "Wiki-Seite organisieren",
  wikiPageIcon: "Seiten-Symbol",
  wikiUseIcon: "Symbol {{ icon }} verwenden",
  wikiIconKnowledge: "Buch",
  wikiIconHome: "Startseite",
  wikiIconTicket: "Dokument",
  wikiMovePage: "Seite verschieben",
  wikiParentPage: "Übergeordnete Seite",
  wikiRoot: "Wiki-Stammebene",
  wikiMoveUp: "Nach oben",
  wikiMoveDown: "Nach unten",

  // Wiki page tree
  wikiRepositoryDocuments: "Repository-Dokumente",
  wikiCodeDocsLoadFailed: "Code-Dokumente konnten nicht geladen werden.",
  wikiReadOnlyDocs:
    "Repository-Dokumente sind schreibgeschützt. Verschiebe Quelldateien in der IDE.",
  wikiPageMoveFailed: "Seite konnte nicht verschoben werden. Versuche es erneut.",
  wikiMovePageNamed: "{{ title }} verschieben",
  wikiOnlyProjectPages: "Hierher können nur Wiki-Seiten aus diesem Projekt verschoben werden.",
  wikiToggleChildren: "Unterseiten von {{ title }} umschalten",
  wikiSourcePath: "Quelle {{ path }}",
  wikiSearch: "Wiki durchsuchen",
  wikiCodeDocs: "Code-Doku",
  wikiLoadingCodeDocs: "Code-Dokumente werden geladen…",
  wikiNoCodeDocs: "Dieses Repository enthält keine Code-Dokumente.",

  // Wiki search
  wikiSearchAndCodeDocs: "Wiki und Code-Doku durchsuchen",
  wikiCloseSearch: "Suche schließen",
  wikiSearchHint: "Durchsuche Titel und Seiteninhalte.",
  wikiSearchFailed:
    "Suche fehlgeschlagen. Deine Verbindung oder der Server ist möglicherweise nicht erreichbar.",
  wikiTryAgain: "Erneut versuchen",
  wikiSearching: "Suche läuft…",
  wikiNoMatchingPages: "Keine passenden Seiten.",
  wikiCodeDocsPath: "Code-Doku · {{ path }}",

  // Wiki document & actions
  wikiSourcesLoadFailed: "Quellen konnten nicht geladen werden.",
  wikiPageTitle: "Titel der Wiki-Seite",
  wikiActions: "Wiki-Aktionen",
  wikiCompareChanges: "Änderungen vergleichen",
  wikiViewInGit: "In Git ansehen",
  wikiOpenProjectIde: "Projekt-IDE öffnen",
  wikiPageOptions: "Seitenoptionen",
  wikiUpdateTooltip:
    "Aktualisiert das Projekt-Wiki aus dem aktuellen Quellstand. Gespeicherte Seiten und manuelle Bearbeitungen bleiben erhalten.",
  wikiUpdateProject: "Projekt-Wiki aktualisieren",
  wikiLoadingSources: "Quellen werden geladen…",
  wikiNoLinkedSources: "Keine verknüpften Quellen.",
  wikiArchivePage: "Seite archivieren",
  wikiConflictNotice:
    "Dieser Abschnitt wurde geändert, während du bearbeitet hast. Wähle eine Ausgangsversion; dein Entwurf wurde nicht überschrieben.",
  wikiYourDraft: "Dein Entwurf",
  wikiSavedPage: "Gespeicherte Seite",
  wikiKeepDraft: "Meinen Entwurf behalten",
  wikiUseSavedPage: "Gespeicherte Seite verwenden",
  wikiRepositoryDocument: "Repository-Dokument",

  // Wiki generation & empty states
  wikiUpdating: "Wiki wird aktualisiert…",
  wikiUpdateFailed: "Wiki-Aktualisierung fehlgeschlagen.",
  wikiUpdateFailedRetained:
    "Aktualisierung fehlgeschlagen. Deine gespeicherten Seiten sind weiterhin verfügbar.",
  wikiCreationFailed: "Wiki-Erstellung fehlgeschlagen.",
  wikiUpdateDetails: "Details zur Aktualisierung",
  wikiRetryUpdate: "Aktualisierung wiederholen",
  wikiRetryCreation: "Erstellung wiederholen",
  wikiLoading: "Wiki wird geladen…",
  wikiChoosePage: "Wähle eine Wiki-Seite zum Lesen aus.",
  wikiGenerating: "Das Projekt-Wiki wird erstellt.",
  wikiGeneratePrompt: "Erstelle das Projekt-Wiki aus dem aktuellen Commit.",
  wikiCreateProject: "Projekt-Wiki erstellen",
  wikiElapsedUnderMinute: "weniger als einer Minute",
  wikiElapsedOneMinute: "1 Minute",
  wikiElapsedMinutes: "{{ count }} Minuten",
  wikiProgressQueued: "Vorgemerkt — wartet auf einen freien Wiki-Worker.",
  wikiProgressPlanning: "Planung: Repository wird gelesen und Themen werden ausgewählt.",
  wikiProgressWriting:
    "Schreibe Guide {{ position }} von {{ total }}{{ topicSuffix }}. Jeder Guide wird recherchiert, geschrieben und vor dem Veröffentlichen geprüft.",
  wikiProgressPublishingTopic: "Veröffentliche Guide {{ position }} von {{ total }}.",
  wikiProgressPublishing: "Wiki-Seiten werden veröffentlicht.",
  wikiProgressFinishing: "Aktualisierung wird abgeschlossen.",
  wikiProgressReading:
    "Repository wird gelesen und Guides werden geplant. Noch keine Seiten veröffentlicht.",
  wikiProgressRemaining: "Schreibe und prüfe die verbleibenden Guides.",
  wikiProgressPagesOne: "1 Seite bisher veröffentlicht.",
  wikiProgressPagesOther: "{{ count }} Seiten bisher veröffentlicht.",
  wikiProgressRunningFor: "Läuft seit {{ elapsed }}.",
  wikiProgressEstimate:
    "Eine vollständige Aktualisierung dauert ein paar Minuten. Bestehende Seiten bleiben lesbar.",
  wikiFailureHumanEditConflict:
    "Eine Wiki-Aktualisierung überschneidet sich mit manuellen Bearbeitungen. Diese Seite wurde nicht überschrieben. Prüfe ihren Text, bevor du es erneut versuchst.",
  wikiFailureStructuredFormat:
    "Das Wiki-Ergebnis entsprach nicht dem erforderlichen Format. Gespeicherte Seiten bleiben erhalten; wiederhole die Aktualisierung.",
  wikiFailureTopicPlan:
    "Der Wiki-Themenplan enthält ungültige oder doppelte Themen oder Verweise. Gespeicherte Seiten bleiben erhalten; wiederhole die Aktualisierung.",
  wikiFailureTopicQuality:
    "Ein Wiki-Entwurf hat die Quellen- und Qualitätsprüfung nicht bestanden. Gespeicherte Seiten bleiben erhalten; wiederhole die Aktualisierung.",
  wikiFailureSourceEvidence:
    "Die Wiki-Recherche hat Quellen zitiert, die nicht gelesen wurden. Gespeicherte Seiten bleiben erhalten; wiederhole die Aktualisierung.",
  wikiFailureExecutionBounds:
    "Die Wiki-Aktualisierung hat die konfigurierten Ausführungsgrenzen des Modells erreicht. Es wurde keine weitere Anfrage gestartet. Gespeicherte Seiten bleiben erhalten.",
  wikiFailureProviderServerError:
    "Der Wiki-Anbieter konnte die Anfrage aufgrund eines Serverfehlers nicht abschließen. Kabiro hat die Anfrage nicht automatisch wiederholt. Gespeicherte Seiten bleiben erhalten.",
  wikiFailureInvalidCredentials:
    "Der Wiki-Anbieter hat die konfigurierten Zugangsdaten abgelehnt. Prüfe die Modellverbindung. Gespeicherte Seiten bleiben erhalten.",
  wikiFailureModelDenied:
    "Das Wiki-Modell ist über die konfigurierte Verbindung nicht verfügbar oder der Zugriff wurde verweigert. Gespeicherte Seiten bleiben erhalten.",
  wikiFailureRateLimited:
    "Das Anfragelimit des Wiki-Anbieters wurde erreicht. Gespeicherte Seiten bleiben erhalten. Wiederhole die Aktualisierung, sobald wieder Kapazität frei ist.",
  wikiFailureUnsupportedRequest:
    "Der Wiki-Anbieter hat die Anfrage für das konfigurierte Modell abgelehnt. Prüfe Modellverbindung und ausgewähltes Modell. Gespeicherte Seiten bleiben erhalten.",
  wikiFailureModelUnavailable:
    "Das Wiki-Modell ist nicht verfügbar. Prüfe die Projekteinstellungen und versuche es erneut.",
  wikiFailureSourceRead:
    "Die Wiki-Quellen konnten bei dieser Revision nicht gelesen werden. Gespeicherte Seiten bleiben erhalten; wiederhole die Aktualisierung.",
  wikiFailureUnsupportedUpdate:
    "Das Wiki-Modell konnte keine gültige Aktualisierung abschließen. Gespeicherte Seiten bleiben erhalten; wiederhole die Aktualisierung.",
  wikiFailureSourceChanged:
    "Die Wiki-Quellen haben sich während der Aktualisierung geändert. Gespeicherte Seiten bleiben erhalten; eine neue Aktualisierung folgt automatisch.",
  wikiFailureSaveFailed:
    "Die Wiki-Aktualisierung konnte nicht gespeichert werden. Aktuelle Seiten bleiben erhalten; wiederhole die Aktualisierung.",
  wikiFailureRepeatedConflict:
    "Das Wiki wurde während der Aktualisierung mehrfach geändert. Gespeicherte Inhalte bleiben erhalten; versuche es erneut, sobald die Bearbeitungen abgeschlossen sind.",

  // Inbox mentions
  inboxMembersLoadFailed:
    "Projektmitglieder konnten nicht geladen werden. Tippe erneut @, um es noch einmal zu versuchen.",
  inboxLoadingMembers: "Projektmitglieder werden geladen…",
  inboxMentionMember: "Projektmitglied erwähnen",
  inboxRoleContributor: "Produkt-Mitwirkende",
  inboxNoMatchingMembers: "Keine passenden Projektmitglieder.",

  // Inbox ticket people
  inboxUnavailableMember: "Nicht verfügbares Mitglied",
  inboxResponsibleAria: "Verantwortlich: {{ name }}",
  inboxPeopleAddAria: "Personen, Person hinzufügen",
  inboxResponsibleTooltip:
    "Koordiniert dieses Ticket. Ändert nicht, wer daran arbeitet, und vergibt keine Berechtigungen.",
  inboxPeople: "Personen",
  inboxAssignResponsibility: "Verantwortlichkeit zuweisen",
  inboxResponsible: "Verantwortlich",
  inboxSearchMembers: "Projektmitglieder suchen",
  inboxTypeName: "Namen eingeben…",
  inboxNotAssigned: "Nicht zugewiesen",
  inboxNoMatchingMembersShort: "Keine passenden Projektmitglieder",
  inboxNoMembersAvailable: "Keine Projektmitglieder verfügbar",
  inboxFollowing: "Folge ich",
  inboxFollow: "Folgen",
  inboxTicketPeopleLoadFailed: "Personen für das Ticket konnten nicht geladen werden.",
  inboxChangeNotSaved: "Deine Änderung wurde nicht gespeichert. Versuche es erneut.",
  inboxReloadPeople: "Personen neu laden",

  // Inbox workspace
  inboxDescAction:
    "Öffne eine Anfrage, um direkt an der Quelle zu antworten. Lesen allein erledigt sie nicht.",
  inboxDescActivity:
    "Beim Öffnen wird ein Update als gelesen markiert. Archivieren ändert nur deine Inbox.",
  inboxDescArchive:
    "Archivierte Updates bleiben zugänglich. Verschiebe sie bei Bedarf zurück zu Aktivitäten.",
  inboxNoticeArchived: "Aktivität archiviert.",
  inboxNoticeUnread: "Als ungelesen markiert.",
  inboxNoticeMovedToActivity: "Zu Aktivitäten verschoben.",
  inboxNoticeRead: "Als gelesen markiert.",
  inboxWriteFailed:
    "Deine Änderung wurde nicht gespeichert. Aktualisiere die Inbox und wiederhole die Aktion.",
  inboxPersonal: "Persönlicher Posteingang",
  inboxTitle: "Posteingang",
  inboxFilterByProject: "Posteingang nach Projekt filtern",
  inboxAllProjects: "Alle Projekte",
  inboxOptionsAria: "Posteingang-Optionen und Tastenkürzel",
  inboxRefresh: "Posteingang aktualisieren",
  inboxShortcutNextPrev: "Nächster / vorheriger Eintrag",
  inboxShortcutOpen: "Fokussierten Eintrag öffnen",
  inboxShortcutArchive: "Aktivität archivieren",
  inboxShortcutToggleRead: "Gelesen / ungelesen umschalten",
  inboxShortcutHint:
    "Tastenkürzel funktionieren, solange die Liste fokussiert ist. Anfragen müssen direkt an ihrer Quelle bearbeitet werden.",
  inboxSections: "Posteingang-Bereiche",
  inboxSectionNeedsYou: "Wartet auf dich",
  inboxSectionActivity: "Aktivitäten",
  inboxUnreadCount: "{{ count }} ungelesen",
  inboxSectionArchived: "Archiviert",
  inboxLoading: "Dein Posteingang wird geladen…",
  inboxUnavailable:
    "Dein Posteingang ist nicht verfügbar. Versuche es erneut, um nach Anfragen zu suchen.",
  inboxEmptyProject: "Keine passenden Einträge in diesem Projekt.",
  inboxEmptyAction: "Keine Entscheidungen erfordern deine Aufmerksamkeit.",
  inboxEmptyArchive: "Keine archivierten Aktivitäten.",
  inboxEmptyActivity: "Noch keine Aktivitäten.",
  inboxEmptyProjectHint: "Wähle ein anderes Projekt oder kehre zu allen Projekten zurück.",
  inboxEmptyActionHint: "Fragen und Freigaben erscheinen hier, sobald sie dich brauchen.",
  inboxEmptyArchiveHint:
    "Archiviere Aktivitäten, um sie beiseitezulegen, ohne ihre Quelle zu verlieren.",
  inboxEmptyActivityHint:
    "Folge Tickets oder beteilige dich an Diskussionen, um Updates zu erhalten.",
  inboxShowAllProjects: "Alle Projekte anzeigen",
  inboxListRequests: "Anfragen an dich",
  inboxListActivity: "Inbox-Aktivitäten",
  inboxUpdatesCount: "{{ count }} Updates",
  inboxUnread: "Ungelesen",
  inboxOpenRequest: "Anfrage öffnen",
  inboxActionsFor: "Aktionen für {{ title }}",
  inboxMarkAsRead: "Als gelesen markieren",
  inboxMarkAsUnread: "Als ungelesen markieren",
  inboxMarkReadAria: "Als gelesen markieren: {{ title }}",
  inboxMarkUnreadAria: "Als ungelesen markieren: {{ title }}",
  inboxMoveToActivity: "Zu Aktivitäten verschieben",
  inboxArchive: "Archivieren",
  inboxMoveToActivityAria: "Zu Aktivitäten verschieben: {{ title }}",
  inboxArchiveAria: "Archivieren: {{ title }}",

  // Library cover picker
  coverSaveFailed:
    "Deine Cover-Auswahl bleibt erhalten. Versuche es erneut oder lade die Bibliothek neu, falls sie sich geändert hat.",
  coverAppearance: "Cover-Darstellung",
  coverChange: "Cover ändern",
  coverSelection: "Cover-Auswahl",
  coverChoose: "Cover auswählen",
  coverSelected: "{{ name }} ausgewählt",
  coverSelectHint: "Wähle eine Illustration aus.",
  coverSave: "Cover speichern",

  // On-demand repository audit
  learningRepoAuditTitle: "Repository-Audit",
  learningRepoAuditDesc:
    "Starte einen On-Demand-Audit des Standard-Branches, um Architektur-Smells und idiomatische Repository-Guardrails abzuleiten.",
  learningRepoAuditSelectProject: "Wähle ein Projekt aus, um einen Repository-Audit zu starten.",
  learningRepoAuditNow: "Repository-Audit starten",
  learningRepoAuditRequestedNotice: "Repository-Audit-Ticket erstellt.",
};
