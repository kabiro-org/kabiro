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

  // Wiki page organization
  wikiPageUpdateFailed: "Seite konnte nicht aktualisiert werden.",
  wikiOrganizePage: "Wiki-Seite organisieren",
  wikiPageIcon: "Seiten-Symbol",
  wikiUseIcon: "Symbol {{ icon }} verwenden",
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
  wikiEditTitleAria: "{{ title }}, Wiki-Titel bearbeiten",
  wikiEditTitle: "Wiki-Titel bearbeiten",
  wikiPageTitle: "Titel der Wiki-Seite",
  wikiActions: "Wiki-Aktionen",
  wikiDoneEditing: "Bearbeitung beenden",
  wikiCompareChanges: "Änderungen vergleichen",
  wikiViewInGit: "In Git ansehen",
  wikiOpenProjectIde: "Projekt-IDE öffnen",
  wikiPageOptions: "Seitenoptionen",
  wikiEditPage: "Seite bearbeiten",
  wikiHistory: "Verlauf",
  wikiUpdateTooltip:
    "Aktualisiert das Projekt-Wiki aus dem aktuellen Quellstand. Gespeicherte Seiten und manuelle Bearbeitungen bleiben erhalten.",
  wikiUpdateProject: "Projekt-Wiki aktualisieren",
  wikiReadPage: "Seite lesen",
  wikiLoadingSources: "Quellen werden geladen…",
  wikiSources: "Quellen",
  wikiNoLinkedSources: "Keine verknüpften Quellen.",
  wikiArchivePage: "Seite archivieren",
  wikiEditing: "In Bearbeitung",
  wikiConflictNotice:
    "Dieser Abschnitt wurde geändert, während du bearbeitet hast. Wähle eine Ausgangsversion; dein Entwurf wurde nicht überschrieben.",
  wikiYourDraft: "Dein Entwurf",
  wikiSavedPage: "Gespeicherte Seite",
  wikiKeepDraft: "Meinen Entwurf behalten",
  wikiUseSavedPage: "Gespeicherte Seite verwenden",
  wikiRepositoryDocument: "Repository-Dokument",
  wikiEditBody: "Wiki-Inhalt bearbeiten",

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
  wikiNoPublishedPages: "Es wurden noch keine Wiki-Seiten veröffentlicht.",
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
  wikiRevisionProposed: "Vorgeschlagen",

  // Inbox mentions
  inboxMembersLoadFailed:
    "Projektmitglieder konnten nicht geladen werden. Tippe erneut @, um es noch einmal zu versuchen.",
  inboxProjectMembers: "Projektmitglieder",
  inboxLoadingMembers: "Projektmitglieder werden geladen…",
  inboxMentionMember: "Projektmitglied erwähnen",
  inboxRoleDeveloper: "Developer",
  inboxRoleContributor: "Produkt-Mitwirkende",
  inboxNoMatchingMembers: "Keine passenden Projektmitglieder.",

  // Inbox source navigation
  inboxQueue: "Inbox-Warteschlange",
  inboxBackToInbox: "Zurück zur Inbox",
  inboxQueueEnd: "Keine weiteren Einträge in dieser Warteschlange",
  inboxNextItem: "Nächster Eintrag",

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
  learningTargetFactoryDefect: "Kabiro-Defekt",
  learningScopeFactoryWide: "Kabiro-weit",
  learningScopeFactory: "Kabiro",
  learningScopePersonal: "Persönlich",
  learningScopeProject: "Projekt",
  learningScopeExact: "Exakt",

  // Learning work chart
  learningMetricOutcomes: "Arbeit",
  learningMetricQuality: "Geprüfte Qualität",
  learningMetricCost: "Modellkosten",
  learningMetricElapsed: "Dauer",
  learningDurationMin: "{{ value }} Min.",
  learningDurationSec: "{{ value }} Sek.",
  learningChartDayCost: "{{ date }}. {{ cost }} bekannte Schätzung",
  learningChartDayCostIncomplete: "{{ date }}. {{ cost }} plus unbekannte Kosten",
  learningChartDayNoOps: "{{ date }}. Keine abgeschlossenen Vorgänge",
  learningChartDayElapsed: "{{ date }}. Median {{ duration }}, inkl. Warteschlange und Ausführung",
  learningChartDayQuality:
    "{{ date }}. {{ supported }} bestätigt, {{ problems }} Probleme, {{ unknown }} unbekannt, von {{ reviewed }} geprüften Fällen",
  learningChartDayOutcomes:
    "{{ date }}. {{ completed }} abgeschlossen, {{ failed }} fehlgeschlagen oder unterbrochen, {{ unknown }} unbekannt, von {{ operations }} abgeschlossenen Vorgängen",
  learningSupported: "Bestätigt",
  learningProblem: "Problem",
  learningInsufficientEvidence: "Unzureichende Belege",
  learningCompleted: "Abgeschlossen",
  learningFailedInterrupted: "Fehlgeschlagen / unterbrochen",
  learningUnknown: "Unbekannt",
  learningKnownEstimate: "Bekannte Schätzung",
  learningMedianElapsed: "Median-Vorgangsdauer",
  learningWorkTrends: "Arbeitstrends",
  learningMetric: "Kennzahl",
  learningChartMetric: "Diagramm-Kennzahl",
  learningPeriod28Days: "28 Tage · UTC",
  learningViewDailyData: "Tagesdaten ansehen",
  learningMetricByDay: "{{ metric }} pro Tag",
  learningIncompleteCost: "Unvollständige Kosten",
  learningChartHintQuality:
    "Nur bewertete Fälle. Fehlende Belege bleiben unbekannt; dies spiegelt nicht die Qualität aller Arbeiten wider.",
  learningChartHintElapsed:
    "Von der Warteschlange bis zum Abschluss, nicht die reine Modellzeit. Unterschiedliche Aktivitäten sind kein direkter Benchmark.",
  learningChartHintCost:
    "Gespeicherte Modellpreis-Schätzungen inkl. Arbeitsprüfung. Fehlende Preise bedeuten nicht null.",
  learningChartHintOutcomes:
    "Abgeschlossene Modellvorgänge. Abgeschlossen bedeutet nicht unabhängig verifiziert.",
  learningDailyData: "Tagesdaten",
  learningDailyDataSubtitle:
    "Letzte 28 Tage, UTC. Leere Qualitätszellen bedeuten, dass keine geprüften Belege vorliegen.",
  learningColDate: "Datum",
  learningColOperations: "Vorgänge",
  learningColReviewed: "Geprüft",
  learningColSupportedProblems: "Bestätigt / Probleme",
  learningColAvoidableRework: "Vermeidbare Nacharbeit",
  learningColKnownCost: "Bekannte Kosten",
  learningColElapsedMedian: "Median-Dauer",
  learningReworkKnownRatio: "{{ avoidable }} / {{ known }} bekannt",
  learningPlusUnknown: "+ unbekannt",
  learningNoObservation: "Keine Beobachtung",

  // Learning dashboard
  learningWaitingStartsAt: "Startet bei 6 ausgewählten Fällen oder um {{ clock }}.",
  learningWaitingPassed:
    "24-Stunden-Grenze erreicht ({{ clock }}); startet beim nächsten Hintergrundlauf.",
  learningCalibrationRunning:
    "Bewertungsmodell wird anhand fester Fälle kalibriert, bevor die Arbeitsprüfung startet.",
  learningCalibrationPassed: "Bewertungsmodell anhand fester Fälle kalibriert.",
  learningCalibrationRetrying:
    "Kalibrierung wird vor der nächsten Prüfung wiederholt ({{ attempts }} von {{ max }} Versuchen).",
  learningCalibrationClosed:
    "Kalibrierung nach {{ max }} Versuchen fehlgeschlagen. Aktualisiere das Planungsmodell oder die Bewertungsanweisungen, um fortzufahren.",
  learningCalibrationUnconfirmed:
    "Der letzte Kalibrierungsaufruf ist unbestätigt und wird nicht automatisch wiederholt.",
  learningCalibrationDefault: "Die erste Prüfung beginnt mit festen Kalibrierungsfällen.",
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
  learningAutoSkillsAllowed: "Automatische Skill-Updates · Erlaubt",
  learningAutoSkillsOff: "Automatische Skill-Updates · Aus",
  learningAutoSkillsDesc:
    "Kleine verglichene Anpassungen an aktiven Planungs-Skills nach isolierten Replays und bestandener Bewertung.",
  learningStopAutoSkills: "Automatische Skill-Updates stoppen",
  learningAllowAutoSkills: "Verglichene Skill-Updates erlauben",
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
  learningMethodSubtitle: "Beobachtungen, Bewertungs-Kalibrierung und verglichene Skill-Updates.",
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
  learningComparisonNotDemonstrated:
    "Der verglichene Text-Replay hat keine Verbesserung gezeigt. Die manuelle Übernahme bleibt deine Entscheidung.",
  learningComparisonRunning:
    "Ein verglichener Text-Replay läuft gerade. Wenn du jetzt übernimmst, triffst du stattdessen eine ausdrückliche menschliche Entscheidung.",
  learningComparisonUnconfirmed:
    "Der Vergleich hat kein Ergebnis geliefert und wird nicht automatisch wiederholt. Die manuelle Übernahme bleibt deine Entscheidung.",
  learningComparisonNotBenchmarked:
    "Diese Änderung wurde nicht gebenchmarkt. Die Übernahme protokolliert deine ausdrückliche Entscheidung, keine nachgewiesene Verbesserung.",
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

  // Learning flow
  learningFlowAria: "Übersicht des Lernverlaufs",
  learningPipelineTitle: "Lern-Pipeline",
  learningFlowDecisionsOne: "{{ count }} Entscheidung · Klicke auf einen Knoten zum Prüfen",
  learningFlowDecisionsOther: "{{ count }} Entscheidungen · Klicke auf einen Knoten zum Prüfen",
  learningFlowLiveHint: "Live-Beobachtungsverlauf · Klicke auf eine Stufe für den Status",
  learningFlowPagerAria: "Frühere Lerneinträge durchblättern",
  learningFlowEarlier: "← Früher",
  learningFlowNewer: "Neuer →",
  learningFlowDiagramAria:
    "Selbstlern-Pipeline von beobachteter Arbeit über Prüfentscheidungen bis zum aktiven Batch. Nutze die beschrifteten Schaltflächen, um jede Stufe zu prüfen.",
  learningFlowLast28Days: "Letzte 28 Tage",
  learningFlowObservedWork: "Beobachtete Arbeit",
  learningFlowWaitingForWork: "Wartet auf Arbeit",
  learningFlowObservedDesc:
    "Abgeschlossene Arbeit und Fehler werden automatisch im Hintergrund ohne zusätzliche KI-Aufrufe erfasst.",
  learningFlowNextBatch: "Nächster Batch",
  learningFlowListening: "Beobachtet",
  learningFlowQueuedZero: "0 / 6 vorgemerkt",
  learningFlowQueueDesc:
    "Bereit für neue Arbeit. Eine gebündelte Prüfung startet automatisch nach 6 ausgewählten Fällen oder 24 Stunden.",
  learningFlowJudgeCalibrated: "Bewertung kalibriert",
  learningFlowReviewCompare: "Prüfen & vergleichen",
  learningFlowReviewRunning: "Prüfung läuft",
  learningFlowProposalCountOne: "{{ count }} Vorschlag",
  learningFlowProposalCountOther: "{{ count }} Vorschläge",
  learningFlowGradingBatch: "Batch wird bewertet",
  learningFlowReadyForDecision: "Bereit zur Entscheidung",
  learningFlowReviewsRetainedOne: "{{ count }} Prüfung gespeichert",
  learningFlowReviewsRetainedOther: "{{ count }} Prüfungen gespeichert",
  learningFlowAwaitingFirstBatch: "Wartet auf ersten Batch",
  learningFlowEvidenceReview: "Belegprüfung",
  learningFlowProposalsReadyOne:
    "{{ count }} belegter Verbesserungsvorschlag steht zur Prüfung und zum Vergleich mit der Basis bereit.",
  learningFlowProposalsReadyOther:
    "{{ count }} belegte Verbesserungsvorschläge stehen zur Prüfung und zum Vergleich mit der Basis bereit.",
  learningFlowGradingDesc:
    "Eine gebündelte Prüfung bewertet gespeicherte Fälle anhand fester Kalibrierungsregeln.",
  learningFlowReviewDesc:
    "Gebündelte Prüfungen bewerten gespeicherte Belege und schlagen nur bei klarer Grundlage exakte, prüfbare Änderungen vor.",
  learningFlowAutoAdoptOn: "Auto-Übernahme aktiv",
  learningFlowHumanApproval: "Manuelle Freigabe",
  learningFlowAdoptedChanges: "Übernommene Änderungen",
  learningFlowActiveCount: "{{ count }} aktiv",
  learningFlowRevertedCount: "{{ count }} zurückgesetzt",
  learningFlowNoneActive: "Keine aktiv",
  learningFlowActiveRules: "Aktive Regeln",
  learningFlowAdoptedActiveOne:
    "{{ count }} geprüfte Verbesserung ist aktiv. Jede Änderung bleibt mit vollständiger Basishistorie rückgängig machbar.",
  learningFlowAdoptedActiveOther:
    "{{ count }} geprüfte Verbesserungen sind aktiv. Jede Änderung bleibt mit vollständiger Basishistorie rückgängig machbar.",
  learningFlowAdoptedDesc:
    "Freigegebene oder geprüfte Verbesserungen greifen sauber in künftigen Sitzungen mit Ein-Klick-Rückgängig.",
  learningFlowActivePass: "Aktiver Durchlauf",
  learningFlowReviewingBatch: "Batch wird geprüft",
  learningFlowLoopPaused: "Schleife pausiert",
  learningFlowPaused: "Pausiert",
  learningFlowBatchQueued: "Batch vorgemerkt",
  learningFlowQueuedOf: "{{ count }} von {{ total }} vorgemerkt",
  learningFlowClosedLoopActive: "Regelkreis aktiv",
  learningFlowActiveRulesOne: "{{ count }} aktive Regel",
  learningFlowActiveRulesOther: "{{ count }} aktive Regeln",
  learningFlowCadenceAria: "28-Tage-Beobachtungsrhythmus",
  learningFlowCadenceTip: "{{ date }} · {{ observed }} beobachtet, {{ reviewed }} geprüft",
  learningFlowRecentDecisions: "Aktuelle Lernentscheidungen",
  learningInspectDecision: "Entscheidung & Belege prüfen",
  learningReviewWaitingBatch: "Wartenden Batch prüfen",
  learningBrowseReviewHistory: "Prüfverlauf durchsuchen",

  // Learning history
  learningAppliedImprovementsAria: "Übernommene Verbesserungen",
  learningAppliedChanges: "Übernommene Änderungen",
  learningAppliedChangesDesc:
    "Die Veröffentlichung wird getrennt von der Wirkung protokolliert. Hier wird keine gemessene Verbesserung behauptet.",
  learningStateReverted: "Zurückgesetzt",
  learningStateApplied: "Übernommen",
  learningAppliedMeta: "{{ scope }} {{ kind }} · {{ label }} · Version {{ version }} · {{ date }}",
  learningAdoptedAuto:
    "Auf Grundlage gespeicherter Freigabe nach verglichenem Text-Replay übernommen.",
  learningAppliedHuman: "Durch ausdrückliche menschliche Entscheidung übernommen.",
  learningRevertedRecovery: "Nach einem verglichenen Wiederherstellungs-Replay zurückgesetzt.",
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
  learningComparedChanges: "Verglichene Änderungen",
  learningComparedChangesCount: "Verglichene Änderungen · {{ count }}",
  learningComparedChangesDesc:
    "Verglichene, werkzeugfreie Text-Replays mit festem Modell und fester Rubrik. Dies prüft das beobachtete Anweisungsproblem, nicht die gesamte Kabiro-Qualität oder Live-Tool-Verhalten.",
  learningPhaseRecovery: "Wiederherstellung",
  learningPhaseAdoption: "Übernahme",
  learningHideDetails: "Details ausblenden",
  learningInspect: "Prüfen",
  learningSkillPersonal: "Persönlicher Skill",
  learningSkillProject: "Projekt-Skill",
  learningBaselineVersion: "Basisversion {{ version }}",
  learningBaselineInstruction: "Basis-Anweisung",
  learningCandidateInstruction: "Kandidaten-Anweisung",
  learningTaskNumber: "Aufgabe {{ number }}",
  learningCandidateResponse: "Kandidaten-Antwort",
  learningBaselineResponse: "Basis-Antwort",
  learningNotJudged: "Nicht bewertet",
  learningReviewHistoryAria: "Prüfverlauf und Belege",
  learningReviewHistoryCount: "Prüfverlauf & Belege · {{ count }}",
  learningNoReviewYet:
    "Noch keine Prüfung. Ausgewählte Arbeit wartet auf sechs Fälle, 24 Stunden oder „Jetzt prüfen“.",
  learningJudgeCalibration: "Bewertungs-Kalibrierung",
  learningWorkCasesOne: "{{ count }} Arbeitsfall",
  learningWorkCasesOther: "{{ count }} Arbeitsfälle",
  learningCalibrationStatusPassed: "Bestanden",
  learningCalibrationStatusNotCalibrated: "Nicht kalibriert",
  learningHideEvidence: "Belege ausblenden",
  learningVerificationSupported: "Verifikation bestätigt",
  learningVerificationProblem: "Verifikationsproblem",
  learningVerificationNotEstablished: "Verifikation nicht nachgewiesen",
  learningShortened: "gekürzt",

  // Learning review now
  learningReviewCallsPassed: "1 Prüfaufruf",
  learningReviewCallsRunning: "1 Prüfaufruf, nachdem die laufende Kalibrierung bestanden wurde",
  learningReviewCallsDefault:
    "zuerst 1 Kalibrierungsaufruf (bis zu {{ max }}, falls ein fester Fall falsch bewertet wird), danach 1 Prüfaufruf",
  learningReviewRequestedStatus:
    "Prüfung angefordert am {{ clock }}. Sie startet innerhalb einer Minute, nachdem das Bewertungsmodell kalibriert ist. Eine Anfrage verfällt nach einer Stunde.",
  learningReviewNow: "Jetzt prüfen",
  learningConfirmReviewNowAria: "Sofortige Prüfung bestätigen",
  learningReviewNowConfirmOne:
    "{{ count }} ausgewählten Fall jetzt prüfen? Dies löst kostenpflichtige Aufrufe des Planungsmodells aus: {{ calls }}. Es nutzt das konfigurierte Planungsmodell nach Prüfung deiner aktuellen Berechtigung und der Pause-Einstellung, liest nur die gespeicherten Belege dieses Falls und wiederholt niemals einen Aufruf mit verlorenem Ergebnis.",
  learningReviewNowConfirmOther:
    "{{ count }} ausgewählte Fälle jetzt prüfen? Dies löst kostenpflichtige Aufrufe des Planungsmodells aus: {{ calls }}. Es nutzt das konfigurierte Planungsmodell nach Prüfung deiner aktuellen Berechtigung und der Pause-Einstellung, liest nur die gespeicherten Belege dieser Fälle und wiederholt niemals einen Aufruf mit verlorenem Ergebnis.",
  learningStartPaidReview: "Kostenpflichtige Prüfung starten",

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
