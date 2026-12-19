#![no_main]

use libfuzzer_sys::fuzz_target;
use observatory_compat::{assess, CompatibilityPolicy};
use observatory_diff::diff;
use observatory_interface::{ContractInterface, INTERFACE_SCHEMA_VERSION};
use observatory_spec::{
    SpecEnum, SpecEnumCase, SpecErrorEnum, SpecEvent, SpecEventParam, SpecField, SpecFunction,
    SpecParam, SpecStruct, SpecType, SpecUnion, SpecUnionCase,
};

const MAX_INPUT_BYTES: usize = 4096;
const MAX_ENTITIES: usize = 4;
const MAX_MEMBERS: usize = 4;
const MAX_TYPE_DEPTH: usize = 5;

struct Reader<'a> {
    bytes: &'a [u8],
    offset: usize,
}

impl<'a> Reader<'a> {
    fn new(bytes: &'a [u8]) -> Self {
        Self { bytes, offset: 0 }
    }

    fn byte(&mut self) -> u8 {
        let value = self.bytes.get(self.offset).copied().unwrap_or(0);
        self.offset = self.offset.saturating_add(1);
        value
    }

    fn count(&mut self, max: usize) -> usize {
        usize::from(self.byte()) % (max + 1)
    }

    fn name(&mut self, prefixes: &[&str]) -> String {
        let prefix = prefixes[usize::from(self.byte()) % prefixes.len()];
        let index = self.byte() % 4;
        format!("{prefix}{index}")
    }

    fn doc(&mut self) -> String {
        let len = usize::from(self.byte()) % 12;
        let mut text = String::with_capacity(len);
        for _ in 0..len {
            let byte = self.byte();
            text.push((b'a' + (byte % 26)) as char);
        }
        text
    }
}

fn scalar_type(reader: &mut Reader<'_>) -> SpecType {
    match reader.byte() % 8 {
        0 => SpecType::Val,
        1 => SpecType::Bool,
        2 => SpecType::U32,
        3 => SpecType::I64,
        4 => SpecType::Symbol,
        5 => SpecType::Address,
        6 => SpecType::Bytes,
        _ => SpecType::Duration,
    }
}

fn spec_type(reader: &mut Reader<'_>, depth: usize) -> SpecType {
    if depth >= MAX_TYPE_DEPTH {
        return scalar_type(reader);
    }
    match reader.byte() % 12 {
        0 => SpecType::Val,
        1 => SpecType::Bool,
        2 => SpecType::U32,
        3 => SpecType::Symbol,
        4 => SpecType::Address,
        5 => SpecType::Option(Box::new(spec_type(reader, depth + 1))),
        6 => SpecType::Vec(Box::new(spec_type(reader, depth + 1))),
        7 => SpecType::Result {
            ok: Box::new(spec_type(reader, depth + 1)),
            error: Box::new(spec_type(reader, depth + 1)),
        },
        8 => SpecType::Map {
            key: Box::new(spec_type(reader, depth + 1)),
            value: Box::new(spec_type(reader, depth + 1)),
        },
        9 => {
            let len = reader.count(3);
            SpecType::Tuple((0..len).map(|_| spec_type(reader, depth + 1)).collect())
        }
        10 => SpecType::Udt {
            name: reader.name(&["T", "E", "U"]),
        },
        _ => SpecType::BytesN {
            bytes: u32::from(reader.byte()),
        },
    }
}

fn function(reader: &mut Reader<'_>) -> SpecFunction {
    let input_count = reader.count(MAX_MEMBERS);
    let output_count = reader.count(1);
    SpecFunction {
        name: reader.name(&["f", "g", "h"]),
        doc: reader.doc(),
        inputs: (0..input_count)
            .map(|_| SpecParam {
                name: reader.name(&["a", "b", "c"]),
                doc: reader.doc(),
                ty: spec_type(reader, 0),
            })
            .collect(),
        outputs: (0..output_count).map(|_| spec_type(reader, 0)).collect(),
    }
}

fn struct_type(reader: &mut Reader<'_>) -> SpecStruct {
    let field_count = reader.count(MAX_MEMBERS);
    SpecStruct {
        name: reader.name(&["S", "P", "Q"]),
        doc: reader.doc(),
        fields: (0..field_count)
            .map(|_| SpecField {
                name: reader.name(&["x", "y", "z"]),
                doc: reader.doc(),
                ty: spec_type(reader, 0),
            })
            .collect(),
    }
}

fn union_type(reader: &mut Reader<'_>) -> SpecUnion {
    let case_count = reader.count(MAX_MEMBERS);
    SpecUnion {
        name: reader.name(&["U", "V", "W"]),
        doc: reader.doc(),
        cases: (0..case_count)
            .map(|_| {
                let type_count = reader.count(2);
                SpecUnionCase {
                    name: reader.name(&["u", "v", "w"]),
                    doc: reader.doc(),
                    types: (0..type_count).map(|_| spec_type(reader, 0)).collect(),
                }
            })
            .collect(),
    }
}

fn enum_cases(reader: &mut Reader<'_>) -> Vec<SpecEnumCase> {
    let case_count = reader.count(MAX_MEMBERS);
    (0..case_count)
        .map(|_| SpecEnumCase {
            name: reader.name(&["e", "k", "m"]),
            doc: reader.doc(),
            value: u32::from(reader.byte()),
        })
        .collect()
}

fn event(reader: &mut Reader<'_>) -> SpecEvent {
    let topic_count = reader.count(2);
    let param_count = reader.count(MAX_MEMBERS);
    SpecEvent {
        name: reader.name(&["ev", "ev2", "ev3"]),
        doc: reader.doc(),
        prefix_topics: (0..topic_count)
            .map(|_| reader.name(&["p", "q", "r"]))
            .collect(),
        params: (0..param_count)
            .map(|_| SpecEventParam {
                name: reader.name(&["a", "b", "c"]),
                ty: spec_type(reader, 0),
                location: if reader.byte() % 2 == 0 {
                    "data".to_string()
                } else {
                    "topic_list".to_string()
                },
            })
            .collect(),
        data_format: match reader.byte() % 3 {
            0 => "single_value",
            1 => "vec",
            _ => "map",
        }
        .to_string(),
    }
}

fn build_interface(bytes: &[u8]) -> ContractInterface {
    let mut reader = Reader::new(bytes);
    let function_count = reader.count(MAX_ENTITIES);
    let struct_count = reader.count(MAX_ENTITIES);
    let union_count = reader.count(MAX_ENTITIES);
    let enum_count = reader.count(MAX_ENTITIES);
    let error_enum_count = reader.count(MAX_ENTITIES);
    let event_count = reader.count(MAX_ENTITIES);

    ContractInterface {
        schema_version: INTERFACE_SCHEMA_VERSION.to_string(),
        functions: (0..function_count).map(|_| function(&mut reader)).collect(),
        structs: (0..struct_count)
            .map(|_| struct_type(&mut reader))
            .collect(),
        unions: (0..union_count).map(|_| union_type(&mut reader)).collect(),
        enums: (0..enum_count)
            .map(|_| SpecEnum {
                name: reader.name(&["E", "K", "M"]),
                doc: reader.doc(),
                cases: enum_cases(&mut reader),
            })
            .collect(),
        error_enums: (0..error_enum_count)
            .map(|_| SpecErrorEnum {
                name: reader.name(&["Err", "Err2", "Err3"]),
                doc: reader.doc(),
                cases: enum_cases(&mut reader),
            })
            .collect(),
        events: (0..event_count).map(|_| event(&mut reader)).collect(),
    }
}

fuzz_target!(|data: &[u8]| {
    let bounded = &data[..data.len().min(MAX_INPUT_BYTES)];
    let split = bounded.len() / 2;
    let (old_bytes, new_bytes) = bounded.split_at(split);
    let old = build_interface(old_bytes);
    let new = build_interface(new_bytes);

    let first = diff(&old, &new);
    let second = diff(&old, &new);
    assert_eq!(first, second, "interface diff must be deterministic");

    let strict = assess(&old, &new, CompatibilityPolicy::strict());
    let lenient = assess(&old, &new, CompatibilityPolicy::lenient());
    assert_eq!(strict.diff, first, "strict assessment must reuse the diff");
    assert_eq!(
        lenient.diff, first,
        "lenient assessment must reuse the diff"
    );
});
