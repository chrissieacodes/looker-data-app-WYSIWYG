project_name: "looker_data_app_copilot"

# =============================================================================
# Looker Extension Manifest — Data App Copilot (Single-OAuth)
# =============================================================================
# Single-OAuth Architecture (zero second login popup for Looker users):
#   1. Users log into Looker once.
#   2. Looker serves `bundle.js` natively inside the Extension Framework; `entry.js`
#      calls `connectExtensionHost()` + `LookerExtensionSDK.createClient()`.
#   3. Live LookML queries & schema browsing execute under the signed-in user's
#      exact Looker permissions (`core40SDK`).
#   4. Agent, canvas editing, and preview frames talk to your Cloud Run Python
#      service via `extensionSDK.serverProxy`, injecting `copilot_shared_secret`
#      server-side from Looker User Attributes and reading `copilot_backend_url`
#      so admins can swap backend URLs without rebuilding `bundle.js`.
# =============================================================================

application: data_app_copilot {
  label: "Data App Copilot"

  # Production: served directly from this LookML project (`bundle.js`)
  file: "bundle.js"
  # Local Looker Extension Dev override (uncomment only for local hot-reload):
  # url: "http://localhost:8775/extension/bundle.js"

  entitlements: {
    local_storage: yes
    navigation: yes
    new_window: yes
    new_window_external_urls: [
      "https://*.looker.com/*",
      "https://looker.cloud-bi-opm.com/*",
      "https://github.com/*",
      "https://*.run.app/*"
    ]
    use_form_submit: yes
    use_embeds: yes
    use_downloads: yes
    use_iframes: yes
    use_clipboard: yes

    # Looker Core API methods executed directly under the signed-in Looker user
    core_api_methods: [
      "me",
      "all_lookml_models",
      "lookml_model_explore",
      "run_inline_query",
      "all_dashboards",
      "dashboard"
    ]

    # OAuth2 endpoints for zero-cookie IAP Google OIDC + per-user Looker OAuth 2.0 PKCE
    oauth2_urls: [
      "https://accounts.google.com/o/oauth2/v2/auth",
      "https://looker.cloud-bi-opm.com/auth",
      "https://looker.cloud-bi-opm.com/api/token"
    ]

    # Cloud Run Agent Sidecar + gstatic runtime assets (called via serverProxy & preview iframe)
    external_api_urls: [
      "https://www.gstatic.com",
      "https://fonts.googleapis.com",
      "https://fonts.gstatic.com",
      "http://localhost:8775",
      "https://looker-data-app-copilot-82452831399.us-central1.run.app",
      "https://*.run.app",
      "https://looker.cloud-bi-opm.com"
    ]

    # Scoped Looker User Attributes (Looker auto-prefixes `looker_data_app_copilot_data_app_copilot_`):
    #   - `copilot_shared_secret`:         hidden secret injected server-side by serverProxy
    #   - `copilot_backend_url`:           HTTPS URL of your Cloud Run service (e.g. https://...run.app)
    #   - `copilot_save_template`:         "true" / "false" permission flag for saving org templates
    #   - `copilot_google_oauth_client_id`: Google OAuth Web Client ID in IAP programmatic_clients (zero-cookie IAP!)
    scoped_user_attributes: [
      "copilot_shared_secret",
      "copilot_backend_url",
      "copilot_save_template",
      "copilot_google_oauth_client_id"
    ]
  }
}
