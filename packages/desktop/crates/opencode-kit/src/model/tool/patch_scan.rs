//! Targeted streaming extraction of `metadata.files[i].patch` strings without building a DOM.

use serde::de::{self, DeserializeSeed, Deserializer as _, IgnoredAny, MapAccess, SeqAccess, Visitor};

use crate::model::parse::lenient::{KeyStr, drain_map, drain_seq, lenient_arms, map_visitor};

/// Streams `metadata.files[target_index].patch` without building a `Vec<&RawValue>` or `Value` DOM.
pub(crate) fn extract_file_patch(metadata_raw: &str, target_index: usize) -> Option<String> {
    let mut out = [None];
    extract_file_patches(metadata_raw, &[target_index], &mut out);
    out[0].take()
}

/// Streams `metadata.files[i].patch` for strictly ascending `targets` into `out` in one pass.
/// Skips non-target elements and sibling keys via `IgnoredAny`, drains the full JSON document so
/// `de.end()` validates trailing syntax, and applies last-wins on duplicate `"files"`/`"patch"` keys.
pub(super) fn extract_file_patches(metadata_raw: &str, targets: &[usize], out: &mut [Option<String>]) {
    out.fill(None);
    if targets.is_empty() { return; }
    struct FilePatch(Option<String>);
    map_visitor!('de, FilePatch, FilePatch(None), |map| {
        let mut patch = None;
        while let Some(k) = map.next_key::<KeyStr<'de>>()? {
            if &*k == "patch" { patch = map.next_value::<crate::json::lenient::StrictLenientString>()?.0; } else { map.next_value::<IgnoredAny>()?; }
        }
        Ok(FilePatch(patch))
    });
    struct Files<'a>(&'a [usize], &'a mut [Option<String>]);
    impl<'de> DeserializeSeed<'de> for Files<'_> {
        type Value = ();
        fn deserialize<D: de::Deserializer<'de>>(self, d: D) -> Result<(), D::Error> { self.1.fill(None); d.deserialize_any(self) }
    }
    impl<'de> Visitor<'de> for Files<'_> {
        lenient_arms!((), ());
        fn visit_map<A: MapAccess<'de>>(self, map: A) -> Result<(), A::Error> { drain_map(map) }
        fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<(), A::Error> {
            let (mut idx, mut pos) = (0usize, 0usize);
            while let Some(&target) = self.0.get(pos) {
                if idx == target {
                    let Some(FilePatch(patch)) = seq.next_element()? else { return Ok(()); };
                    if let Some(slot) = self.1.get_mut(pos) { *slot = patch; }
                    pos += 1;
                } else if seq.next_element::<IgnoredAny>()?.is_none() { return Ok(()); }
                idx += 1;
            }
            drain_seq(seq)
        }
    }
    struct Meta<'a>(&'a [usize], &'a mut [Option<String>]);
    impl<'de> Visitor<'de> for Meta<'_> {
        lenient_arms!((), ());
        fn visit_seq<A: SeqAccess<'de>>(self, seq: A) -> Result<(), A::Error> { drain_seq(seq) }
        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<(), A::Error> {
            while let Some(k) = map.next_key::<KeyStr<'de>>()? {
                if &*k == "files" { map.next_value_seed(Files(self.0, self.1))?; } else { map.next_value::<IgnoredAny>()?; }
            }
            Ok(())
        }
    }
    let mut de = serde_json::Deserializer::from_str(metadata_raw);
    if de.deserialize_any(Meta(targets, out)).and_then(|()| de.end()).is_err() { out.fill(None); }
}
