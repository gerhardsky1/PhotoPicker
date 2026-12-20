# Notiz-Inbox

Kleine Web-App (PWA) fürs Android-Handy:

- **Sprachaufnahme** aufnehmen → Gemini transkribiert → Audio + Transkript landen in der OneDrive
- **Handschrift** fotografieren oder als Bild/PDF wählen → Gemini liest den Text → Original + Text landen im selben Ordner

**Besprechung:** Aufnahme starten, am Ende fragt die App, ob auch handschriftliche Notizen fotografiert werden sollen. Alles zusammen wird zu einem PDF (Handschrift-Text, Transkript, Fotos als Anhang).

In der OneDrive landen pro Eintrag das PDF (wahlweise auch Markdown) und die Originale, z. B. `2026-12-19_14-30-05_Titel.pdf`, `…_Titel.m4a`, `…_Titel_Seite-1.jpg`.
Einträge bleiben am Gerät gespeichert, bis der Upload geklappt hat (auch ohne Netz).

## Einrichtung (einmalig)

1. **Hosting:** GitHub → Repository → *Settings → Pages* → Quelle „Deploy from a branch“, Branch wählen, Ordner `/docs`.
   Die App läuft dann unter `https://<benutzer>.github.io/PhotoPicker/`.
2. **Gemini-API-Schlüssel** in Google AI Studio erstellen.
3. **OneDrive-Zugriff:** im Microsoft Entra Admin Center (*App-Registrierungen → Neue Registrierung*)
   - Kontotypen: „Konten in einem beliebigen Organisationsverzeichnis und persönliche Microsoft-Konten“
   - Umleitungs-URI: Typ **Single-Page-Anwendung (SPA)**, Wert = die Adresse der App (wird in den Einstellungen der App angezeigt)
   - Die „Anwendungs-ID (Client)“ kopieren.
4. App am Handy in Chrome öffnen → *Einstellungen*: Schlüssel, Client-ID und Zielordner eintragen → *Bei OneDrive anmelden*.
5. Chrome-Menü → *Zum Startbildschirm hinzufügen*.

## Hinweise

- API-Schlüssel und Anmeldung werden nur lokal im Browser des Geräts gespeichert, nicht im Repository.
- Transkription bis ca. 14 MB pro Datei (rund 55 Minuten Aufnahme). Größere Dateien lassen sich „ohne Transkript“ hochladen.
- Während der Aufnahme die App im Vordergrund lassen; der Bildschirm bleibt dabei eingeschaltet.

## Android-APK

Im Ordner `android/` liegt eine native Hülle (WebView), die dieselbe App als installierbare APK verpackt – ohne Hosting.
Bauen: `ANDROID_SDK=… KEYSTORE=… KEYPASS=… android/build.sh` (benötigt Android-SDK mit Plattform 35 und Build-Tools 35.0.0, ab Android 10).

Für die APK lautet die Umleitungs-URI in der Microsoft-App-Registrierung (Typ SPA):
`https://appassets.androidplatform.net/index.html`
