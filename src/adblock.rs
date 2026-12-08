//! Native macOS WebKit Content Blocker (`WKContentRuleList`).
//! Compiles a curated ad & tracker rule list directly in WebKit's native engine
//! (zero JS overhead per page) and attaches/detaches it live on all tabs.

pub const RULE_LIST_ID: &str = "com.juninhopo.vim-browser.adblock.v1";

/// Returns a Safari/WKWebView `WKContentRuleList` JSON array blocking major ad networks,
/// trackers, and cosmetic ad containers while preserving OAuth, Slack, Gmail, WhatsApp,
/// GitHub, and streaming logins.
pub fn content_rules_json() -> String {
    let blocked_domains: &[&str] = &[
        // Ad networks
        "doubleclick\\.net",
        "googlesyndication\\.com",
        "googleadservices\\.com",
        "adservice\\.google\\.",
        "pagead2\\.googlesyndication\\.com",
        "tpc\\.googlesyndication\\.com",
        "amazon-adsystem\\.com",
        "taboola\\.com",
        "outbrain\\.com",
        "criteo\\.com",
        "criteo\\.net",
        "adroll\\.com",
        "pubmatic\\.com",
        "rubiconproject\\.com",
        "openx\\.net",
        "adnxs\\.com",
        "media\\.net",
        "revcontent\\.com",
        "mgid\\.com",
        "teads\\.tv",
        "sharethrough\\.com",
        "yieldmo\\.com",
        "casalemedia\\.com",
        "indexww\\.com",
        "3lift\\.com",
        "smartadserver\\.com",
        "moatads\\.com",
        "adsrvr\\.org",
        "advertising\\.com",
        "quantserve\\.com",
        "scorecardresearch\\.com",
        // Social / video ad endpoints
        "alb\\.reddit\\.com",
        "events\\.redditmedia\\.com",
        "ads-api\\.twitter\\.com",
        "ads-twitter\\.com",
        "analytics\\.tiktok\\.com",
        "ads\\.linkedin\\.com",
        "px\\.ads\\.linkedin\\.com",
        // Heavy trackers & session recorders
        "google-analytics\\.com",
        "analytics\\.google\\.com",
        "googletagmanager\\.com",
        "hotjar\\.com",
        "hotjar\\.io",
        "fullstory\\.com",
        "clarity\\.ms",
        "mixpanel\\.com",
        "cdn\\.segment\\.com",
        "api\\.segment\\.io",
        "amplitude\\.com",
        "snap\\.licdn\\.com",
        "connect\\.facebook\\.net/en_US/fbevents\\.js",
        "facebook\\.com/tr",
        "bat\\.bing\\.com",
        "newrelic\\.com",
        "bam\\.nr-data\\.net",
        "browser-intake-datadoghq\\.com",
    ];

    let mut rules: Vec<serde_json::Value> = Vec::with_capacity(blocked_domains.len() + 6);

    for dom in blocked_domains {
        rules.push(serde_json::json!({
            "trigger": {
                "url-filter": format!("^https?://([^/]+\\.)?{dom}"),
                "load-type": ["third-party"]
            },
            "action": { "type": "block" }
        }));
    }

    // YouTube ad endpoints (first-party & third-party)
    for yt_pat in [
        "^https?://([^/]+\\.)?youtube\\.com/api/stats/ads",
        "^https?://([^/]+\\.)?youtube\\.com/pagead/",
        "^https?://([^/]+\\.)?youtube\\.com/ptracking",
        "^https?://([^/]+\\.)?youtube\\.com/get_midroll_",
    ] {
        rules.push(serde_json::json!({
            "trigger": { "url-filter": yt_pat },
            "action": { "type": "block" }
        }));
    }

    // Cosmetic hiding for common ad slots (YouTube, Reddit promoted posts, AdSense)
    rules.push(serde_json::json!({
        "trigger": { "url-filter": ".*" },
        "action": {
            "type": "css-display-none",
            "selector": ".adsbygoogle, ins.adsbygoogle, [id^='google_ads_iframe'], shreddit-ad-post, shreddit-comments-page-ad, .promotedlink, ytd-ad-slot-renderer, ytd-promoted-sparkles-web-renderer, .ytp-ad-overlay-container, #player-ads, [data-ad-slot]"
        }
    }));

    serde_json::to_string(&rules).unwrap_or_else(|_| "[]".to_string())
}

/// Applies or removes the native WebKit `WKContentRuleList` on a single `WKWebView`.
#[cfg(target_os = "macos")]
pub fn sync_webview_adblock(webview: &wry::WebView, enabled: bool) {
    use block2::RcBlock;
    use objc2::runtime::AnyObject;
    use objc2::{class, msg_send};
    use wry::WebViewExtMacOS;

    let wk = webview.webview();
    unsafe {
        let config: *mut AnyObject = msg_send![&*wk, configuration];
        if config.is_null() {
            return;
        }
        let ucc: *mut AnyObject = msg_send![config, userContentController];
        if ucc.is_null() {
            return;
        }
        if !enabled {
            let _: () = msg_send![ucc, removeAllContentRuleLists];
            return;
        }

        let store: *mut AnyObject = msg_send![class!(WKContentRuleListStore), defaultStore];
        if store.is_null() {
            return;
        }

        let make_ns = |s: &str| -> *mut AnyObject {
            let c = std::ffi::CString::new(s).unwrap_or_default();
            msg_send![class!(NSString), stringWithUTF8String: c.as_ptr()]
        };

        let ns_id = make_ns(RULE_LIST_ID);
        let ns_json = make_ns(&content_rules_json());

        // Retain UCC across the async WebKit compile callback, then release after attaching.
        let ucc_retained: *mut AnyObject = msg_send![ucc, retain];
        let completion = RcBlock::new(move |rule_list: *mut AnyObject, _err: *mut AnyObject| {
            if !rule_list.is_null() && !ucc_retained.is_null() {
                let _: () = msg_send![ucc_retained, removeAllContentRuleLists];
                let _: () = msg_send![ucc_retained, addContentRuleList: rule_list];
            }
            if !ucc_retained.is_null() {
                let _: () = msg_send![ucc_retained, release];
            }
        });

        let _: () = msg_send![
            store,
            compileContentRuleListForIdentifier: ns_id,
            encodedContentRuleList: ns_json,
            completionHandler: &*completion
        ];
        std::mem::forget(completion);
    }
}

#[cfg(not(target_os = "macos"))]
pub fn sync_webview_adblock(_webview: &wry::WebView, _enabled: bool) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generates_valid_wk_content_rule_list_json() {
        let raw = content_rules_json();
        let parsed: serde_json::Value = serde_json::from_str(&raw).expect("valid JSON");
        let arr = parsed.as_array().expect("JSON array");
        assert!(arr.len() >= 45, "expected at least 45 blocker rules");
        for rule in arr {
            assert!(rule.get("trigger").and_then(|t| t.get("url-filter")).is_some());
            assert!(rule.get("action").and_then(|a| a.get("type")).is_some());
        }
        // Ensure essential daily-driver domains are never in the blocklist
        assert!(!raw.contains("slack\\.com"));
        assert!(!raw.contains("whatsapp\\.com"));
        assert!(!raw.contains("mail\\.google\\.com"));
        assert!(!raw.contains("accounts\\.google\\.com"));
        assert!(!raw.contains("github\\.com"));
        assert!(!raw.contains("netflix\\.com"));
    }
}
