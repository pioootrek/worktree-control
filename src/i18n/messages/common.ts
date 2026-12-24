const pl = {
  "common.cancel": "Anuluj",
  "common.save": "Zapisz",
  "common.close": "Zamknij",
  "common.home": "Dom",
  "common.browse": "Przeglądaj",

  "picker.parent": "Przejdź do katalogu nadrzędnego",
  "picker.loadingDirectory": "Wczytywanie katalogu…",
  "picker.readingDirectories": "Odczytywanie katalogów…",
  "picker.directories": "Katalogi",
  "picker.noDirectories": "Brak podkatalogów.",
  "picker.selectDirectory": "Wybierz ten katalog",
  "picker.readingFiles": "Odczytywanie plików…",
  "picker.certificateFiles": "Katalogi i pliki certyfikatów",
  "picker.noCertificateFiles": "Brak plików PEM, CRT, CER lub KEY.",
  "picker.truncated": "Lista jest niepełna. Jeśli brakuje na niej pozycji, wpisz ścieżkę ręcznie.",

  "language.label": "Zmień język na angielski",

  "theme.light": "Włącz jasny motyw",
  "theme.dark": "Włącz ciemny motyw",

  "operation.start": "uruchomienia",
  "operation.stop": "zatrzymania",
  "operation.restart": "restartu",
  "operation.switch": "przełączenia",

  "http.error": "Błąd HTTP {status}",
} as const;

const en: Record<keyof typeof pl, string> = {
  "common.cancel": "Cancel",
  "common.save": "Save",
  "common.close": "Close",
  "common.home": "Home",
  "common.browse": "Browse",

  "picker.parent": "Go to the parent directory",
  "picker.loadingDirectory": "Loading directory…",
  "picker.readingDirectories": "Reading directories…",
  "picker.directories": "Directories",
  "picker.noDirectories": "No subdirectories.",
  "picker.selectDirectory": "Select this directory",
  "picker.readingFiles": "Reading files…",
  "picker.certificateFiles": "Directories and certificate files",
  "picker.noCertificateFiles": "No PEM, CRT, CER, or KEY files found.",
  "picker.truncated": "This list is incomplete. If an entry is missing, type its path.",

  "language.label": "Switch language to Polish",

  "theme.light": "Use light theme",
  "theme.dark": "Use dark theme",

  "operation.start": "start",
  "operation.stop": "stop",
  "operation.restart": "restart",
  "operation.switch": "switch",

  "http.error": "HTTP error {status}",
};

export const common = { pl, en };
