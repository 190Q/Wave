use base64::{Engine as _, engine::general_purpose::STANDARD};
use ring::signature::{ED25519, UnparsedPublicKey};
use serde::Deserialize;
use std::collections::HashSet;

const MAX_PAYLOAD_BYTES: usize = 64 * 1024 * 1024;
const MAX_KEY_ID_BYTES: usize = 128;
const SIGNATURE_DOMAIN: &[u8] = b"Wave plugin signature v1\0";
const TRUST_STORE: &str = include_str!("../plugin-trust.json");

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TrustStore {
    version: u8,
    keys: Vec<TrustKey>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TrustKey {
    key_id: String,
    public_key: String,
}

fn valid_key_id(key_id: &str) -> bool {
    !key_id.is_empty() && key_id.len() <= MAX_KEY_ID_BYTES && !key_id.chars().any(char::is_control)
}

fn decode_fixed<const N: usize>(encoded: &str) -> Option<[u8; N]> {
    if encoded.len() != N.div_ceil(3) * 4 {
        return None;
    }
    let bytes = STANDARD.decode(encoded).ok()?;
    if bytes.len() != N || STANDARD.encode(&bytes) != encoded {
        return None;
    }
    bytes.try_into().ok()
}

fn verify_with_store(
    payload: &[u8],
    key_id: &str,
    signature: &str,
    trust_store: &str,
) -> Result<bool, String> {
    if payload.is_empty() || payload.len() > MAX_PAYLOAD_BYTES {
        return Err("Invalid plugin payload size".into());
    }
    if !valid_key_id(key_id) {
        return Ok(false);
    }
    let Some(signature) = decode_fixed::<64>(signature) else {
        return Ok(false);
    };

    let store: TrustStore =
        serde_json::from_str(trust_store).map_err(|_| "Invalid plugin trust store")?;
    if store.version != 1 {
        return Err("Unsupported plugin trust store version".into());
    }

    let mut ids = HashSet::new();
    let mut public_key = None;
    for key in store.keys {
        if !valid_key_id(&key.key_id) || !ids.insert(key.key_id.clone()) {
            return Err("Invalid plugin trust store key ID".into());
        }
        let key_bytes =
            decode_fixed::<32>(&key.public_key).ok_or("Invalid plugin trust store public key")?;
        if key.key_id == key_id {
            public_key = Some(key_bytes);
        }
    }
    let Some(public_key) = public_key else {
        return Ok(false);
    };

    let mut message = Vec::with_capacity(SIGNATURE_DOMAIN.len() + payload.len());
    message.extend_from_slice(SIGNATURE_DOMAIN);
    message.extend_from_slice(payload);
    Ok(UnparsedPublicKey::new(&ED25519, public_key)
        .verify(&message, &signature)
        .is_ok())
}

#[tauri::command]
pub fn verify_plugin_signature(
    payload: Vec<u8>,
    key_id: String,
    signature: String,
) -> Result<bool, String> {
    verify_with_store(&payload, &key_id, &signature, TRUST_STORE)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::signature::{Ed25519KeyPair, KeyPair};

    fn fixture() -> (Ed25519KeyPair, String) {
        let key = Ed25519KeyPair::from_seed_unchecked(&[7; 32]).unwrap();
        let store = format!(
            r#"{{"version":1,"keys":[{{"keyId":"test-key","publicKey":"{}"}}]}}"#,
            STANDARD.encode(key.public_key().as_ref())
        );
        (key, store)
    }

    fn sign(key: &Ed25519KeyPair, payload: &[u8]) -> String {
        let mut message = SIGNATURE_DOMAIN.to_vec();
        message.extend_from_slice(payload);
        STANDARD.encode(key.sign(&message).as_ref())
    }

    #[test]
    fn verifies_only_the_exact_payload_and_pinned_key() {
        let (key, store) = fixture();
        let payload = b"disposable plugin package";
        let signature = sign(&key, payload);
        assert_eq!(
            STANDARD.encode(key.public_key().as_ref()),
            "6kpsY+KcUgq+9VB7Ey7F+ZVHdq6+vnuSQh7qaRRG0iw="
        );
        assert_eq!(
            signature,
            "cDDA579/IvvHpgwG3pXdgu69A7KRMpuXhSPE97HO+YKkBOGPy69/sPTWRGRh/hFJ4w/nsuRgs6u9N/3vSz7SDA=="
        );

        assert_eq!(
            verify_with_store(payload, "test-key", &signature, &store),
            Ok(true)
        );
        assert_eq!(
            verify_with_store(b"altered", "test-key", &signature, &store),
            Ok(false)
        );
        assert_eq!(
            verify_with_store(payload, "unknown", &signature, &store),
            Ok(false)
        );
        assert_eq!(
            verify_with_store(
                payload,
                "test-key",
                &signature,
                r#"{"version":1,"keys":[]}"#
            ),
            Ok(false)
        );
        assert_eq!(
            verify_with_store(payload, "test-key", "invalid", &store),
            Ok(false)
        );
        assert_eq!(
            verify_with_store(payload, "test-key", signature.trim_end_matches('='), &store),
            Ok(false)
        );

        let wrong_domain = STANDARD.encode(key.sign(payload).as_ref());
        assert_eq!(
            verify_with_store(payload, "test-key", &wrong_domain, &store),
            Ok(false)
        );
        let mut altered_signature = STANDARD.decode(&signature).unwrap();
        altered_signature[0] ^= 1;
        assert_eq!(
            verify_with_store(
                payload,
                "test-key",
                &STANDARD.encode(altered_signature),
                &store
            ),
            Ok(false)
        );
    }

    #[test]
    fn rejects_bad_stores_and_payload_sizes() {
        let (key, store) = fixture();
        let signature = sign(&key, b"payload");
        assert!(verify_with_store(b"", "test-key", &signature, &store).is_err());
        assert!(
            verify_with_store(
                &vec![0; MAX_PAYLOAD_BYTES + 1],
                "test-key",
                &signature,
                &store
            )
            .is_err()
        );
        assert!(verify_with_store(b"payload", "test-key", &signature, "{}").is_err());
        assert!(
            verify_with_store(
                b"payload",
                "test-key",
                &signature,
                r#"{"version":1,"keys":[{"keyId":"test-key","publicKey":"not-base64"}]}"#
            )
            .is_err()
        );
        let duplicate = format!(
            r#"{{"version":1,"keys":[{{"keyId":"test-key","publicKey":"{0}"}},{{"keyId":"test-key","publicKey":"{0}"}}]}}"#,
            STANDARD.encode(key.public_key().as_ref())
        );
        assert!(verify_with_store(b"payload", "test-key", &signature, &duplicate).is_err());
    }
}
