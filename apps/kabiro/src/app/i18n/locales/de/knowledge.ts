import type { MatchingTranslations } from "../../types";
import type { knowledgeEn } from "../en/knowledge";

export const knowledgeDe: MatchingTranslations<typeof knowledgeEn> = {
  // Wiki workspace & navigation
  wikiBrowsePages: "Wiki-Seiten durchsuchen",
  wikiPages: "Seiten",
  wikiNavigation: "Wiki-Navigation",
  wikiNavigationWidth: "Breite der Wiki-Navigation",
  wikiRestoreFailed: "Revision konnte nicht wiederhergestellt werden.",
  wikiPageUnavailable:
    "Diese Wiki-Seite ist nicht verfügbar. Sie wurde möglicherweise archiviert oder umbenannt.",
  wikiHistoryLoadFailed:
    "Verlauf konnte nicht geladen werden. Schließe ihn und versuche es erneut.",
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
  wikiIconIde: "Code",
  wikiIconPreview: "Vorschau",
  wikiIconSettings: "Einstellungen",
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
  wikiHistory: "Verlauf",
  wikiUpdateTooltip:
    "Aktualisiert das Projekt-Wiki aus dem aktuellen Quellstand. Gespeicherte Seiten und manuelle Bearbeitungen bleiben erhalten.",
  wikiUpdateProject: "Projekt-Wiki aktualisieren",
  wikiLoadingSources: "Quellen werden geladen…",
  wikiSources: "Quellen",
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
  wikiFailureTopicCoverage:
    "Der Wiki-Plan deckte wichtige Themen für Lesende nicht ab. Gespeicherte Seiten bleiben erhalten; wiederhole die Aktualisierung.",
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

  // Wiki revision history
  wikiSelectedRevision: "Ausgewählte Wiki-Revision",
  wikiRevisionActions: "Aktionen für Wiki-Revision",
  wikiViewSourceChange: "Quelländerung ansehen",
  wikiRestoreVersion: "Diese Version wiederherstellen",
  wikiHumanEdit: "Manuelle Bearbeitung",
  wikiAiUpdate: "KI-Aktualisierung",
  wikiHistoricalPage: "Historische Seite",
  wikiHistoryPanel: "Wiki-Verlauf",
  wikiCurrentVersion: "Aktuelle Version",
  wikiAiAuthor: "KI",

  // Inbox mentions
  inboxMembersLoadFailed:
    "Projektmitglieder konnten nicht geladen werden. Tippe erneut @, um es noch einmal zu versuchen.",
  inboxProjectMembers: "Projektmitglieder",
  inboxLoadingMembers: "Projektmitglieder werden geladen…",
  inboxMentionMember: "Projektmitglied erwähnen",
  inboxRoleDeveloper: "Developer",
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
  inboxPersonal: "Persönliche Inbox",
  inboxTitle: "Inbox",
  inboxFilterByProject: "Inbox nach Projekt filtern",
  inboxAllProjects: "Alle Projekte",
  inboxOptionsAria: "Inbox-Optionen und Tastenkürzel",
  inboxRefresh: "Inbox aktualisieren",
  inboxShortcutNextPrev: "Nächster / vorheriger Eintrag",
  inboxShortcutOpen: "Fokussierten Eintrag öffnen",
  inboxShortcutArchive: "Aktivität archivieren",
  inboxShortcutToggleRead: "Gelesen / ungelesen umschalten",
  inboxShortcutHint:
    "Tastenkürzel funktionieren, solange die Liste fokussiert ist. Anfragen müssen direkt an ihrer Quelle bearbeitet werden.",
  inboxSections: "Inbox-Bereiche",
  inboxSectionNeedsYou: "Wartet auf dich",
  inboxSectionActivity: "Aktivitäten",
  inboxUnreadCount: "{{ count }} ungelesen",
  inboxSectionArchived: "Archiviert",
  inboxLoading: "Deine Inbox wird geladen…",
  inboxUnavailable:
    "Deine Inbox ist nicht verfügbar. Versuche es erneut, um nach Anfragen zu suchen.",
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

  // Learning target labels & scopes
  learningTargetSkill: "Skill",
  learningTargetKnowledge: "Wiki",
  learningTargetInput: "Projekt-Input",
  learningTargetTests: "Tests",
  learningTargetCi: "Projekt-CI",
  learningTargetInstructions: "Repository-Anweisungen",
  learningTargetKabiroDefect: "Kabiro-Defekt",
  learningFieldInstructions: "Anweisungen",
  learningFieldDescription: "Beschreibung",
  learningFieldBody: "Seiteninhalt",
  learningScopeKabiroWide: "Kabiro-weit",
  learningScopeKabiro: "Kabiro",
  learningScopePersonal: "Persönlich",
  learningScopeProject: "Projekt",
  learningScopeExact: "Exakt",

  // Learning verdicts & labels
  learningSupported: "Bestätigt",
  learningProblem: "Problem",
  learningInsufficientEvidence: "Unzureichende Belege",
  learningUnknown: "Unbekannt",
  learningPlusUnknown: "+ unbekannt",
  learningReviewStateRunning: "Läuft",
  learningReviewStateCompleted: "Abgeschlossen",
  learningReviewStateFailed: "Fehlgeschlagen",
  learningReviewStateUncertain: "Unbestätigt",
  learningOutcomeCompleted: "Abgeschlossen",
  learningOutcomeFailed: "Fehlgeschlagen",
  learningOutcomeInterrupted: "Unterbrochen",
  learningActivityResearch: "Recherche",
  learningActivityRequirements: "Anforderungen",
  learningActivityCoding: "Coding",
  learningActivityWiki: "Wiki",
  learningActivitySetup: "Projekt-Setup",
  learningActivityInput: "Projekt-Input",
  learningActivityProjectMessage: "Projekt-Chat",
  learningActivityProjectAnswer: "Projekt-Antwort",
  learningActivityChangeStart: "Build-Start",
  learningActivityChangePrompt: "Build-Auftrag",
  learningActivityChangeRepair: "Build-Korrektur",
  learningActivityChangeReview: "Änderungsprüfung",
  learningEvidenceKindTask: "Aufgabe",
  learningEvidenceKindOutcome: "Ergebnis",
  learningEvidenceKindArtifact: "Artefakt",
  learningEvidenceKindFeedback: "Feedback",
  learningEvidenceKindConfiguration: "Konfiguration",

  // Learning dashboard
  learningWaitingStartsAt: "Startet bei 6 ausgewählten Fällen oder um {{ clock }}.",
  learningWaitingPassed:
    "24-Stunden-Grenze erreicht ({{ clock }}); startet beim nächsten Hintergrundlauf.",
  learningDashboardAria: "Kabiro-Monitoring",
  learningPendingProposalsCount: "Ausstehende Vorschläge · {{ count }}",
  learningActiveReview: "Aktive Prüfung",
  learningQueuedForReview: "Zur Prüfung vorgemerkt",
  learningPendingProposalsDesc:
    "Prüfe belegte Vorschläge, bevor du sie übernimmst oder als Ticket teilst.",
  learningWaitingCaseOne: "{{ count }} ausgewählter Fall wartet auf eine Prüfung.",
  learningWaitingCaseOther: "{{ count }} ausgewählte Fälle warten auf eine Prüfung.",
  learningWaitingPaused: "Pausiert, solange Lernen deaktiviert ist.",
  learningWaitingDefault: "Startet bei 6 ausgewählten Fällen oder nach 24 Stunden.",
  learningReviewRunning: "Eine Prüfung dieser Arbeit läuft gerade.",
  learningWhyThisChange: "Warum diese Änderung",
  learningShareAsTicket: "Als Ticket teilen",
  learningCreateTicket: "Ticket erstellen",
  learningDismissProposal: "Verwerfen",
  learningPolicyTitle: "Lernrichtlinie",
  learningPolicyDesc: "Steuere automatische Hintergrundprüfungen und verglichene Skill-Updates.",
  learningPolicyCounts:
    "{{ observed }} beobachtet · {{ selected }} ausgewählt · {{ reviewed }} geprüft",
  learningHowReviewsWork: "So funktionieren Prüfungen",
  learningHistoryEvidenceCount: "Verlauf & Belege ({{ count }})",
  learningAutoReviewOn: "Automatische Prüfung aktiv",
  learningPaused: "Lernen pausiert",
  learningParentPausedHint:
    "Das Projekt-Lernen ist pausiert. Deine persönliche Einstellung kann das nicht überschreiben.",
  learningBatchCadenceHint: "Gebündelte Prüfung nach 6 ausgewählten Fällen oder 24 Stunden.",
  learningPauseAction: "Lernen pausieren",
  learningResumeAction: "Lernen fortsetzen",
  learningWorkQualityCost: "Arbeit, Qualität & Kosten",
  learningWorkSummaryPersonal: "Letzte 28 Tage deiner privaten Arbeit.",
  learningWorkSummaryShared: "Letzte 28 Tage abgeschlossener Arbeit und Prüfabdeckung.",
  learningRefreshObservations: "Beobachtungen aktualisieren",
  learningSettledOperations: "Abgeschlossene Vorgänge",
  learningEvidenceReviewed: "Geprüfte Belege",
  learningOfSelected: "/ {{ count }} ausgewählt",
  learningAvoidableRework: "Vermeidbare Nacharbeit",
  learningTooFewForRate: "zu wenige für eine Quote",
  learningKnownCases: "bekannte Fälle",
  learningUntilReviewed: "bis zur Prüfung",
  learningKnownModelCost: "Bekannte Modellkosten",
  learningEstimated: "geschätzt",
  learningFewCasesOne: "Bisher nur {{ count }} Fall geprüft — zu wenig für einen Trend.",
  learningFewCasesOther: "Bisher nur {{ count }} Fälle geprüft — zu wenige für einen Trend.",
  learningNoWork28Days:
    "Keine abgeschlossene Arbeit in den letzten 28 Tagen. Diagramme füllen sich, sobald Arbeit abgeschlossen wird.",
  learningDetailScopeOwnHint:
    "Kosten und Vorgangszahlen sind deine eigenen; die Prüfabdeckung spiegelt die gemeinsame Arbeit wider.",
  learningMethodSubtitle:
    "Beobachtungen, gebündelte Arbeitsprüfungen und verglichene Skill-Updates.",
  learningMethodCadence:
    "Eine gebündelte Prüfung läuft nach 6 ausgewählten Fällen oder 24 Stunden und berücksichtigt fehlgeschlagene Arbeit mit gespeicherten Belegen sowie 1 von 5 abgeschlossenen Vorgängen. Das Öffnen dieser Seite startet niemals einen KI-Aufruf.",
  learningMethodAuthorityPersonal:
    "Die Analyse verleiht keine Schreibrechte. Freigaben und Verifikation bleiben bestehen. Automatische Skill-Updates ändern nur aktive Planungs-Skills in diesem persönlichen Kontext; neuere manuelle Bearbeitungen haben immer Vorrang.",
  learningMethodAuthorityProject:
    "Die Analyse verleiht keine Schreibrechte. Freigaben und Verifikation bleiben bestehen. Automatische Skill-Updates ändern nur aktive Planungs-Skills in diesem Projekt; neuere manuelle Bearbeitungen haben immer Vorrang.",
  learningProposalEvidence: "Vorschlagsbelege",
  learningProposalEvidenceSubtitle: "Warum diese Änderung und wie du sie prüfst",
  learningExpectedEffect: "Erwarteter Effekt (ungemessen)",
  learningValidation: "Validierung",
  learningSource: "Quelle",
  learningSourceCasesOne: "{{ count }} Fall",
  learningSourceCasesOther: "{{ count }} Fälle",
  learningSourceEvidenceRefs: "{{ count }} Belegverweise",
  learningCaseLabel: "Fall",
  learningEvidenceLabel: "Beleg",
  learningPrivateTicketNotice:
    "Beim Erstellen eines Tickets werden nur Titel, Änderung, erwarteter Effekt und Validierung geteilt. Private Chats und Quellpakete bleiben privat.",
  learningReviewHistoryTitle: "Prüfverlauf & Belege",
  learningReviewHistorySubtitle: "Verglichene Text-Replays und gespeicherte Prüfbeleg-Pakete.",

  // Learning edit preview
  learningReviewExactEdit: "Exakte Änderung prüfen",
  learningEditMeta: "{{ scope }} {{ kind }} · {{ field }} · Basisversion {{ version }}",
  learningResourceLabel: "Ressource",
  learningCurrentPassage: "Aktueller Abschnitt",
  learningBefore: "Vorher",
  learningProposedPassage: "Vorgeschlagener Abschnitt",
  learningAfter: "Nachher",
  learningEditEffectSkill:
    "Neue Arbeit übernimmt die Version des zuständigen Bereichs. Bereits laufende Durchläufe behalten ihre exakten Skill-Revisionen.",
  learningEditEffectKnowledge:
    "Erstellt eine neue Wiki-Revision. Inhalte außerhalb dieses exakten Abschnitts bleiben unverändert.",
  learningEditEffectInput:
    "Ändert nur die gespeicherte Aufgabe, nachdem die laufende Input-Arbeit abgeschlossen ist. Quellen, Delegation, Schlüssel und Aktivierungsstatus bleiben unverändert.",
  learningShareExactEditCheckbox:
    "Diese exakte Änderung außerhalb meiner privaten Arbeit teilen. Das private Fallpaket nicht teilen.",
  learningApplyBlockedDefault:
    "Die für diese Einstellungen verantwortliche Person muss diese Änderung übernehmen.",
  learningApplyExactEdit: "Exakte Änderung übernehmen",
  learningShareExactEditTicket: "Exakte Änderung als Ticket teilen",
  learningRequestSettingsEditTicket: "Einstellungsänderung als Ticket anfragen",

  // Learning summary strip
  learningFlowAria: "Übersicht des Lernverlaufs",
  learningFlowObservedWork: "Beobachtete Arbeit",
  learningFlowReviewedCount: "{{ count }} geprüft",
  learningFlowNextBatch: "Nächster Batch",
  learningFlowPendingLabel: "Ausstehende Vorschläge",
  learningFlowReviewRunning: "Prüfung läuft",
  learningFlowProposalCountOne: "{{ count }} Vorschlag",
  learningFlowProposalCountOther: "{{ count }} Vorschläge",
  learningFlowAdoptedChanges: "Übernommene Änderungen",
  learningFlowActiveCount: "{{ count }} aktiv",
  learningFlowNoneActive: "Keine aktiv",
  learningFlowPaused: "Pausiert",
  learningFlowQueuedOf: "{{ count }} von {{ total }} vorgemerkt",

  // Learning history
  learningAppliedImprovementsAria: "Übernommene Verbesserungen",
  learningAppliedChanges: "Übernommene Änderungen",
  learningAppliedChangesDesc:
    "Die Veröffentlichung wird getrennt von der Wirkung protokolliert. Hier wird keine gemessene Verbesserung behauptet.",
  learningStateReverted: "Zurückgesetzt",
  learningStateApplied: "Übernommen",
  learningAppliedMeta: "{{ scope }} {{ kind }} · {{ label }} · Version {{ version }} · {{ date }}",
  learningAppliedHuman: "Durch ausdrückliche menschliche Entscheidung übernommen.",
  learningLaterUse:
    "Spätere Nutzung: {{ sampled }} erfasst · {{ reviewed }} geprüft · {{ problems }} mit Problemen.",
  learningInspectEditUses: "Änderung & Stichproben prüfen",
  learningUndoEdit: "Änderung rückgängig machen",
  learningRevertKnowledgeWarning:
    "Prüfe den vorherigen Text gegen aktuelle Quellen, bevor du Wiki-Inhalte wiederherstellst. Stelle keine widerlegten Fakten wieder her.",
  learningAppliedEditTitle: "Übernommene Änderung",
  learningAppliedEditSubtitle: "Akzeptierte Änderung, Revision und spätere Stichproben",
  learningTargetLabel: "Ziel",
  learningRevisionLabel: "Revision",
  learningPreviousPassage: "Vorheriger Abschnitt",
  learningAcceptedPassage: "Akzeptierter Abschnitt",
  learningLatestSampledUses: "Neueste Stichproben",
  learningLatestSampledUsesCount: "Neueste Stichproben · {{ shown }} von {{ total }}",
  learningCasesExactRevisionPrefix: "Diese Fälle protokollieren exakt Revision",
  learningNotReviewed: "Nicht geprüft",
  learningNoVerdictYet: "Noch kein abgeschlossenes Prüfergebnis.",
  learningReviewLabel: "Prüfung",
  learningExcerpt: "Auszug",
  learningCreatedTicketsAria: "Erstellte Verbesserungs-Tickets",
  learningImprovementTickets: "Verbesserungs-Tickets",
  learningTicketCreatedApproval: "Ticket erstellt · Freigabe weiterhin erforderlich",
  learningInspect: "Prüfen",
  learningReviewHistoryAria: "Prüfverlauf und Belege",
  learningReviewHistoryCount: "Prüfverlauf & Belege · {{ count }}",
  learningNoReviewYet:
    "Noch keine Prüfung. Ausgewählte Arbeit wartet auf sechs Fälle, 24 Stunden oder „Jetzt prüfen“.",
  learningWorkCasesOne: "{{ count }} Arbeitsfall",
  learningWorkCasesOther: "{{ count }} Arbeitsfälle",
  learningHideEvidence: "Belege ausblenden",
  learningVerificationSupported: "Verifikation bestätigt",
  learningVerificationProblem: "Verifikationsproblem",
  learningVerificationNotEstablished: "Verifikation nicht nachgewiesen",
  learningShortened: "gekürzt",

  // Learning review now
  learningReviewCallsPassed: "1 Prüfaufruf",
  learningReviewRequestedStatus:
    "Prüfung angefordert am {{ clock }}. Sie startet innerhalb einer Minute. Eine Anfrage verfällt nach einer Stunde.",
  learningReviewNow: "Jetzt prüfen",
  learningConfirmReviewNowAria: "Sofortige Prüfung bestätigen",
  learningReviewNowConfirmOne:
    "{{ count }} ausgewählten Fall jetzt mit dem konfigurierten Planungsmodell prüfen ({{ calls }})? Liest nur gespeicherte Belege dieses Falls.",
  learningReviewNowConfirmOther:
    "{{ count }} ausgewählte Fälle jetzt mit dem konfigurierten Planungsmodell prüfen ({{ calls }})? Liest nur gespeicherte Belege dieser Fälle.",
  learningStartPaidReview: "Prüfung starten",

  // Learning settings
  learningScopeTabProject: "Gemeinsame Projektarbeit",
  learningScopeTabPersonal: "Meine private Arbeit",
  learningScopeTabSystem: "Kabiro-Übersicht",
  learningAuthoritySystemDetail: "Installationsweite 28-Tage-Übersicht.",
  learningAuthorityPrivateLabel: "Privater Bereich",
  learningAuthorityPrivateDetail:
    "Privates Lernen aus deiner Arbeit; nichts wird ohne deine Entscheidung geteilt.",
  learningAuthorityLoadingDetail: "Berechtigungen für den Lernbereich werden geladen…",
  learningAuthorityViewOnly: "Nur Ansicht",
  learningAuthorityViewOnlyDetail:
    "Zum Ändern gemeinsamer Lerneinstellungen ist Projektmanager-Zugriff erforderlich.",
  learningAuthorityManagingProject: "Projekt verwalten",
  learningAuthorityManagingDetail: "Änderungen gelten für das gemeinsame Projekt-Lernen.",
  learningLoadFailed:
    "Der Status des Selbstlernens konnte nicht geladen werden. Prüfe deine Verbindung und aktualisiere die Ansicht.",
  learningSaved: "Gespeichert",
  learningCommandUnconfirmed:
    "Der Befehl ist unbestätigt. Wiederhole dieselbe Aktion oder aktualisiere die Ansicht.",
  learningScopeTabsLabel: "Bereich für Selbstlernen",
  learningLoading: "Selbstlernen wird geladen…",
  learningReviewRequestedNotice: "Prüfung angefordert. Sie startet innerhalb einer Minute.",
};
