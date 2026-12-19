//! Property tests for the bounded WASM inspector.
//!
//! Inputs are deliberately small (a few hundred bytes at most) and biased
//! toward section headers and declared lengths. Failures shrink to a minimal
//! input, and the RNG seed is fixed below so a failure can be replayed exactly.

use observatory_core::ErrorCode;
use observatory_wasm::inspect;
use proptest::prelude::*;
use proptest::test_runner::{Config as ProptestConfig, RngSeed};

const MAX_INPUT: usize = 512;
const FIXED_SEED: u64 = 0x5EED_1234_ABCD_EF01;

fn config() -> ProptestConfig {
    ProptestConfig {
        cases: 128,
        rng_seed: RngSeed::Fixed(FIXED_SEED),
        failure_persistence: None,
        ..ProptestConfig::default()
    }
}

fn push_leb128(mut value: u32, out: &mut Vec<u8>) {
    loop {
        let mut byte = (value & 0x7f) as u8;
        value >>= 7;
        if value != 0 {
            byte |= 0x80;
        }
        out.push(byte);
        if value == 0 {
            break;
        }
    }
}

fn section_ids() -> impl Strategy<Value = u8> {
    prop::sample::select(vec![0u8, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 0x7f, 0xff])
}

fn custom_section(name: &str, payload: &[u8]) -> Vec<u8> {
    let mut section = vec![0u8];
    let mut body = Vec::new();
    push_leb128(name.len() as u32, &mut body);
    body.extend_from_slice(name.as_bytes());
    body.extend_from_slice(payload);
    push_leb128(body.len() as u32, &mut section);
    section.extend(body);
    section
}

fn module_with(sections: &[Vec<u8>], tail: &[u8]) -> Vec<u8> {
    let mut bytes = b"\0asm\x01\0\0\0".to_vec();
    for section in sections {
        bytes.extend_from_slice(section);
    }
    bytes.extend_from_slice(tail);
    bytes
}

fn section_strategy() -> impl Strategy<Value = Vec<u8>> {
    prop_oneof![
        // Section header whose declared length matches the payload.
        (section_ids(), prop::collection::vec(any::<u8>(), 0..64)).prop_map(|(id, body)| {
            let mut section = vec![id];
            push_leb128(body.len() as u32, &mut section);
            section.extend(body);
            section
        }),
        // Declared length independent of the bytes that follow it.
        (
            section_ids(),
            any::<u32>(),
            prop::collection::vec(any::<u8>(), 0..32)
        )
            .prop_map(|(id, declared, body)| {
                let mut section = vec![id];
                push_leb128(declared, &mut section);
                section.extend(body);
                section
            }),
    ]
}

fn module_strategy() -> impl Strategy<Value = Vec<u8>> {
    prop_oneof![
        // A structurally plausible module: preamble plus bounded sections.
        (
            prop::collection::vec(section_strategy(), 0..6),
            prop::collection::vec(any::<u8>(), 0..=16)
        )
            .prop_map(|(sections, tail)| module_with(&sections, &tail)),
        // Arbitrary bytes, including wrong magic and short inputs.
        prop::collection::vec(any::<u8>(), 0..=MAX_INPUT),
        // Preamble followed by arbitrary bytes.
        prop::collection::vec(any::<u8>(), 0..=MAX_INPUT).prop_map(|mut tail| {
            let mut bytes = b"\0asm\x01\0\0\0".to_vec();
            bytes.append(&mut tail);
            bytes
        }),
    ]
}

fn truncated_custom_section_strategy() -> impl Strategy<Value = Vec<u8>> {
    (
        prop::sample::select(vec![
            "contractspecv0",
            "producers",
            "a",
            "long-section-name",
        ]),
        any::<u32>(),
        prop::collection::vec(any::<u8>(), 0..24),
    )
        .prop_map(|(name, slack, partial)| {
            let mut declared = name.len() as u32 + partial.len() as u32;
            // Always declare more bytes than are present.
            let extra = (slack % 64) + 1;
            declared = declared.saturating_add(extra);
            let mut bytes = b"\0asm\x01\0\0\0".to_vec();
            bytes.push(0);
            push_leb128(declared, &mut bytes);
            // Truncate inside the name or payload.
            let mut body = Vec::new();
            push_leb128(name.len() as u32, &mut body);
            body.extend_from_slice(name.as_bytes());
            body.extend_from_slice(&partial);
            let keep = if body.is_empty() {
                0
            } else {
                (slack as usize) % body.len()
            };
            bytes.extend_from_slice(&body[..keep]);
            bytes
        })
}

fn oversized_declared_length_strategy() -> impl Strategy<Value = Vec<u8>> {
    (
        section_ids(),
        prop::sample::select(vec![
            u32::MAX,
            u32::MAX - 1,
            1 << 31,
            (1 << 24) + 7,
            1 << 20,
            0x1000,
        ]),
        prop::collection::vec(any::<u8>(), 0..16),
    )
        .prop_map(|(id, declared, body)| {
            let mut bytes = b"\0asm\x01\0\0\0".to_vec();
            bytes.push(id);
            push_leb128(declared, &mut bytes);
            bytes.extend_from_slice(&body);
            bytes
        })
}

fn assert_bounded_result(bytes: &[u8]) {
    let first = inspect(bytes);
    let second = inspect(bytes);
    assert_eq!(
        first
            .as_ref()
            .map_err(|error| (error.code(), error.to_string())),
        second
            .as_ref()
            .map_err(|error| (error.code(), error.to_string())),
        "inspect must be deterministic for {bytes:02x?}"
    );
    if let Ok(report) = &first {
        assert_eq!(report.size_bytes, bytes.len());
        assert_eq!(report.version, 1);
        assert_eq!(report.artifact_sha256.len(), 64);
        assert!(report.imports.len() <= bytes.len());
        assert!(report.exports.len() <= bytes.len());
        assert!(report.custom_sections.len() <= bytes.len());
        assert!(report.tables.len() <= bytes.len());
        assert!(report.memories.len() <= bytes.len());
        for section in &report.custom_sections {
            assert!(section.size <= bytes.len());
        }
        if let Some(size) = report.contract_spec_bytes {
            assert!(size <= bytes.len());
        }
        // A successful report must be stable when inspected again.
        assert_eq!(first.as_ref().ok(), Some(report));
    }
}

proptest! {
    #![proptest_config(config())]

    #[test]
    fn inspect_is_bounded_and_deterministic(bytes in module_strategy()) {
        prop_assume!(bytes.len() <= MAX_INPUT);
        assert_bounded_result(&bytes);
    }

    #[test]
    fn truncated_custom_sections_are_typed_errors(bytes in truncated_custom_section_strategy()) {
        let first = inspect(&bytes);
        let error = first.expect_err("a truncated custom section must be rejected");
        prop_assert_eq!(error.code(), ErrorCode::Wasm);
        prop_assert!(!error.to_string().is_empty());
        prop_assert_eq!(
            inspect(&bytes).map_err(|error| (error.code(), error.to_string())),
            Err((error.code(), error.to_string()))
        );
    }

    #[test]
    fn oversized_declared_lengths_stay_small_and_typed(
        bytes in oversized_declared_length_strategy(),
    ) {
        prop_assert!(bytes.len() <= 8 + 1 + 5 + 16);
        let error = inspect(&bytes).expect_err("a length past the input must be rejected");
        prop_assert_eq!(error.code(), ErrorCode::Wasm);
        prop_assert_eq!(
            inspect(&bytes).map_err(|error| (error.code(), error.to_string())),
            Err((error.code(), error.to_string()))
        );
    }

    #[test]
    fn exact_section_boundaries_are_valid(
        name in prop::sample::select(vec!["contractspecv0", "contractmetav0", "producers", "x",]),
        payload in prop::collection::vec(any::<u8>(), 0..64),
    ) {
        let bytes = module_with(&[custom_section(name, &payload)], &[]);
        let report = inspect(&bytes).expect("an exact-length custom section is valid");
        prop_assert_eq!(report.size_bytes, bytes.len());
        prop_assert_eq!(report.custom_sections.len(), 1);
        prop_assert_eq!(report.custom_sections[0].name.as_str(), name);
        prop_assert_eq!(report.custom_sections[0].size, payload.len());
        if name == "contractspecv0" {
            prop_assert!(report.has_contract_spec);
            prop_assert_eq!(report.contract_spec_bytes, Some(payload.len()));
        }
        prop_assert_eq!(inspect(&bytes).unwrap(), report);
    }

    #[test]
    fn minimal_module_is_always_valid(extra in prop::collection::vec(any::<u8>(), 0..=32)) {
        let mut bytes = b"\0asm\x01\0\0\0".to_vec();
        bytes.extend_from_slice(&extra);
        assert_bounded_result(&bytes);
    }
}
