# Agent Note: Full application windows in Desktop

Status: implemented

English | [中文](2026-12-01-desktop-application-windows.zh.md)

## Problem

Users need to use different conversations and workspaces side by side while retaining access to the workspace, plugins, settings, and native features from each window.

## Decision

One Desktop process owns the profile and its Host. Every workspace window loads the same application document and preload. The main process routes native operations to registered application windows and validates the requesting main frame where applicable. Additional windows keep viewing and editing state in session storage. The original window uses the established persistent storage so upgrading preserves its saved state.

## Alternatives considered

**A separate Desktop process per window** would contend for the same profile and Host resources. **A conversation-only window** would omit the navigation and native tools required to work independently. **Migrating all windows to session storage** would abandon the original window’s saved state across application restarts.

## Consequences

Each additional window restores its own view on reload. Closing an additional window while another remains can discard its view and unsent drafts. Saved sessions and active tasks belong to the shared Host. Closing the last workspace window hides its existing document and leaves the Host running. See [Desktop window commands](../../../../apps/desktop/README.md#closing-the-window-and-quitting).
