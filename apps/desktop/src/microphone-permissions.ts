/** Microphone access belongs to an application main frame and the operating system. */
import { systemPreferences, type Session, type WebContents } from 'electron'
import { isDesktopDocument } from './ipc.ts'

/**
 * Handle microphone requests from owned application windows; other permissions retain Electron's defaults.
 * @param session - application's browser session.
 * @param owns - whether the contents currently host a trusted application main frame.
 */
export function installMicrophonePermissions(session: Pick<Session, 'setPermissionCheckHandler' | 'setPermissionRequestHandler'>, owns: (contents: WebContents) => boolean): void {
  session.setPermissionCheckHandler((contents, permission, origin, details) => {
    if (permission !== 'media') return true
    return contents !== null && owns(contents) && details.isMainFrame
      && isDesktopDocument(origin, 'app') && details.mediaType === 'audio'
      && (process.platform !== 'darwin' || systemPreferences.getMediaAccessStatus('microphone') === 'granted')
  })
  session.setPermissionRequestHandler((contents, permission, callback, details) => {
    if (permission !== 'media') { callback(true); return }
    const frame = contents.mainFrame
    const allowed = owns(contents) && details.isMainFrame && isDesktopDocument(details.requestingUrl, 'app')
      && 'mediaTypes' in details && details.mediaTypes.length === 1 && details.mediaTypes[0] === 'audio'
    if (!allowed) { callback(false); return }
    if (process.platform !== 'darwin') { callback(true); return }
    void systemPreferences.askForMediaAccess('microphone').then(
      (allowed) => { callback(allowed && owns(contents) && frame === contents.mainFrame) }, () => { callback(false) },
    )
  })
}
