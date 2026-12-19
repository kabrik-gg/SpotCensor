use crate::error::SpotCensorError;

const MAX_REMUX_SAMPLES: usize = 2_000_000;

#[derive(Debug, Clone, Copy)]
struct BoxSlice {
    start: usize,
    header_len: usize,
    box_type: [u8; 4],
    end: usize,
}

impl BoxSlice {
    fn body<'a>(&self, data: &'a [u8]) -> &'a [u8] {
        &data[self.start + self.header_len..self.end]
    }
}

#[derive(Debug, Clone, Copy, Default)]
struct TrexDefaults {
    track_id: u32,
    default_sample_duration: u32,
    default_sample_size: u32,
}

struct ParsedAudioTrack {
    track_id: u32,
    timescale: u32,
    language: u16,
    raw_hdlr: Vec<u8>,
    raw_smhd: Vec<u8>,
    raw_dinf: Vec<u8>,
    raw_stsd: Vec<u8>,
    trex_defaults: Vec<TrexDefaults>,
}

fn read_u16_be(data: &[u8], off: usize) -> Option<u16> {
    let slice = data.get(off..off + 2)?;
    Some(u16::from_be_bytes([slice[0], slice[1]]))
}

fn read_u32_be(data: &[u8], off: usize) -> Option<u32> {
    let slice = data.get(off..off + 4)?;
    Some(u32::from_be_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

fn read_i32_be(data: &[u8], off: usize) -> Option<i32> {
    let slice = data.get(off..off + 4)?;
    Some(i32::from_be_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

fn read_u64_be(data: &[u8], off: usize) -> Option<u64> {
    let slice = data.get(off..off + 8)?;
    Some(u64::from_be_bytes([
        slice[0], slice[1], slice[2], slice[3], slice[4], slice[5], slice[6], slice[7],
    ]))
}

fn read_box_at(data: &[u8], offset: usize, limit: usize) -> Option<BoxSlice> {
    if offset.checked_add(8)? > limit {
        return None;
    }
    let size32 = read_u32_be(data, offset)? as u64;
    let box_type = [
        data[offset + 4],
        data[offset + 5],
        data[offset + 6],
        data[offset + 7],
    ];
    let (header_len, end) = if size32 == 1 {
        if offset.checked_add(16)? > limit {
            return None;
        }
        let size64 = read_u64_be(data, offset + 8)?;
        if size64 < 16 {
            return None;
        }
        let end = offset.checked_add(usize::try_from(size64).ok()?)?;
        (16usize, end)
    } else if size32 == 0 {
        (8usize, limit)
    } else {
        if size32 < 8 {
            return None;
        }
        let end = offset.checked_add(size32 as usize)?;
        (8usize, end)
    };
    if end > limit || end < offset + header_len {
        return None;
    }
    Some(BoxSlice {
        start: offset,
        header_len,
        box_type,
        end,
    })
}

fn iter_boxes(data: &[u8], start: usize, end: usize) -> Vec<BoxSlice> {
    let mut out = Vec::new();
    let mut pos = start;
    while pos < end {
        let Some(b) = read_box_at(data, pos, end) else {
            break;
        };
        pos = b.end;
        out.push(b);
    }
    out
}

/// Returns true when `bytes` is a fragmented MP4 (contains at least one top-level `moof` box).
pub(crate) fn is_fragmented_mp4(bytes: &[u8]) -> bool {
    iter_boxes(bytes, 0, bytes.len())
        .into_iter()
        .any(|b| &b.box_type == b"moof")
}

/// Converts fragmented DASH/HLS `.m4a` (`moof`/`mdat`) into a standard flat `.m4a`.
/// Non-fragmented `.m4a` files are returned unchanged.
pub(crate) fn normalize_m4a_bytes(bytes: Vec<u8>) -> Result<Vec<u8>, SpotCensorError> {
    if !is_fragmented_mp4(&bytes) {
        return Ok(bytes);
    }

    let top_boxes = iter_boxes(&bytes, 0, bytes.len());
    let moov = top_boxes
        .iter()
        .find(|b| &b.box_type == b"moov")
        .copied()
        .ok_or_else(|| SpotCensorError::InvalidAudio("fMP4 missing moov box".to_string()))?;

    let track_info = parse_audio_track_from_moov(&bytes, moov)?;
    let mdat_ranges: Vec<(usize, usize)> = top_boxes
        .iter()
        .filter(|b| &b.box_type == b"mdat")
        .map(|b| (b.start + b.header_len, b.end))
        .collect();

    let mut sample_durations: Vec<u32> = Vec::new();
    let mut sample_sizes: Vec<u32> = Vec::new();
    let mut chunks: Vec<(u32, u32)> = Vec::new();
    let mut flat_mdat: Vec<u8> = Vec::new();

    for (idx, b) in top_boxes.iter().enumerate() {
        if &b.box_type != b"moof" {
            continue;
        }
        let next_mdat = top_boxes[idx + 1..]
            .iter()
            .take_while(|nb| &nb.box_type != b"moof")
            .find(|nb| &nb.box_type == b"mdat")
            .copied();

        extract_moof_samples(
            &bytes,
            *b,
            next_mdat,
            &mdat_ranges,
            &track_info,
            &mut sample_durations,
            &mut sample_sizes,
            &mut chunks,
            &mut flat_mdat,
        )?;
    }

    if sample_sizes.is_empty() || flat_mdat.is_empty() {
        return Err(SpotCensorError::InvalidAudio(
            "fMP4 contained no extractable AAC samples".to_string(),
        ));
    }

    let total_media_dur: u64 = sample_durations.iter().map(|&d| u64::from(d)).sum();
    if total_media_dur == 0 {
        return Err(SpotCensorError::InvalidAudio(
            "fMP4 total media duration is zero".to_string(),
        ));
    }
    let timescale = track_info.timescale.max(1);
    let movie_dur_ms = total_media_dur
        .saturating_mul(1000)
        .saturating_div(u64::from(timescale))
        .max(1);

    let ftyp = build_ftyp_m4a()?;
    let stts = build_stts(&sample_durations)?;
    let stsc = build_stsc(&chunks)?;
    let stsz = build_stsz(&sample_sizes)?;

    let placeholder_offsets = vec![0u32; chunks.len()];
    let placeholder_stco = build_stco(&placeholder_offsets)?;
    let placeholder_moov = build_flat_moov(
        &track_info,
        total_media_dur,
        movie_dur_ms,
        &stts,
        &stsc,
        &stsz,
        &placeholder_stco,
    )?;

    let mdat_payload_start = ftyp.len() + placeholder_moov.len() + 8;
    let mut real_offsets = Vec::with_capacity(chunks.len());
    for &(_, offset_in_mdat) in &chunks {
        let abs_offset = mdat_payload_start + offset_in_mdat as usize;
        let off32 = u32::try_from(abs_offset).map_err(|_| {
            SpotCensorError::InvalidAudio("remuxed M4A exceeds 4 GiB offset limit".to_string())
        })?;
        real_offsets.push(off32);
    }

    let real_stco = build_stco(&real_offsets)?;
    let real_moov = build_flat_moov(
        &track_info,
        total_media_dur,
        movie_dur_ms,
        &stts,
        &stsc,
        &stsz,
        &real_stco,
    )?;
    debug_assert_eq!(placeholder_moov.len(), real_moov.len());

    let mdat_size = u32::try_from(8 + flat_mdat.len()).map_err(|_| {
        SpotCensorError::InvalidAudio("remuxed M4A mdat exceeds 4 GiB limit".to_string())
    })?;

    let mut out = Vec::with_capacity(ftyp.len() + real_moov.len() + 8 + flat_mdat.len());
    out.extend_from_slice(&ftyp);
    out.extend_from_slice(&real_moov);
    out.extend_from_slice(&mdat_size.to_be_bytes());
    out.extend_from_slice(b"mdat");
    out.extend_from_slice(&flat_mdat);
    Ok(out)
}

fn parse_audio_track_from_moov(
    bytes: &[u8],
    moov: BoxSlice,
) -> Result<ParsedAudioTrack, SpotCensorError> {
    let mut trex_defaults = Vec::new();
    let mut best_track: Option<ParsedAudioTrack> = None;

    for child in iter_boxes(bytes, moov.start + moov.header_len, moov.end) {
        if &child.box_type == b"mvex" {
            for mchild in iter_boxes(bytes, child.start + child.header_len, child.end) {
                if &mchild.box_type == b"trex" {
                    let body = mchild.body(bytes);
                    if body.len() >= 20 {
                        if let (Some(track_id), Some(dur), Some(sz)) = (
                            read_u32_be(body, 4),
                            read_u32_be(body, 12),
                            read_u32_be(body, 16),
                        ) {
                            trex_defaults.push(TrexDefaults {
                                track_id,
                                default_sample_duration: dur,
                                default_sample_size: sz,
                            });
                        }
                    }
                }
            }
        } else if &child.box_type == b"trak" && best_track.is_none() {
            if let Some(parsed) = parse_single_trak(bytes, child) {
                best_track = Some(parsed);
            }
        }
    }

    let mut track = best_track.ok_or_else(|| {
        SpotCensorError::InvalidAudio("fMP4 moov missing AAC audio track".to_string())
    })?;
    track.trex_defaults = trex_defaults;
    Ok(track)
}

fn parse_single_trak(bytes: &[u8], trak: BoxSlice) -> Option<ParsedAudioTrack> {
    let mut track_id = 1u32;
    let mut mdia_box: Option<BoxSlice> = None;

    for child in iter_boxes(bytes, trak.start + trak.header_len, trak.end) {
        if &child.box_type == b"tkhd" {
            let body = child.body(bytes);
            let tid_off = if body.first().copied() == Some(1) { 20 } else { 12 };
            if let Some(id) = read_u32_be(body, tid_off) {
                if id != 0 {
                    track_id = id;
                }
            }
        } else if &child.box_type == b"mdia" {
            mdia_box = Some(child);
        }
    }

    let mdia = mdia_box?;
    let mut timescale = 44_100u32;
    let mut language = 0x55C4u16;
    let mut raw_hdlr: Option<Vec<u8>> = None;
    let mut is_soun = false;
    let mut raw_smhd: Option<Vec<u8>> = None;
    let mut raw_dinf: Option<Vec<u8>> = None;
    let mut raw_stsd: Option<Vec<u8>> = None;

    for child in iter_boxes(bytes, mdia.start + mdia.header_len, mdia.end) {
        match &child.box_type {
            b"mdhd" => {
                let body = child.body(bytes);
                let is_v1 = body.first().copied() == Some(1);
                let ts_off = if is_v1 { 20 } else { 12 };
                let lang_off = if is_v1 { 32 } else { 20 };
                if let Some(ts) = read_u32_be(body, ts_off) {
                    if ts > 0 {
                        timescale = ts;
                    }
                }
                if let Some(lang) = read_u16_be(body, lang_off) {
                    language = lang & 0x7FFF;
                }
            }
            b"hdlr" => {
                let body = child.body(bytes);
                if body.get(8..12) == Some(b"soun") {
                    is_soun = true;
                }
                raw_hdlr = wrap_box(b"hdlr", body).ok();
            }
            b"minf" => {
                for mchild in iter_boxes(bytes, child.start + child.header_len, child.end) {
                    match &mchild.box_type {
                        b"smhd" => raw_smhd = wrap_box(b"smhd", mchild.body(bytes)).ok(),
                        b"dinf" => raw_dinf = wrap_box(b"dinf", mchild.body(bytes)).ok(),
                        b"stbl" => {
                            for schild in
                                iter_boxes(bytes, mchild.start + mchild.header_len, mchild.end)
                            {
                                if &schild.box_type == b"stsd" {
                                    raw_stsd = wrap_box(b"stsd", schild.body(bytes)).ok();
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }

    let stsd = raw_stsd?;
    let stsd_body = stsd.get(8..)?;
    let has_mp4a = stsd_body.len() >= 8
        && iter_boxes(stsd_body, 8, stsd_body.len())
            .into_iter()
            .any(|b| &b.box_type == b"mp4a");
    if !is_soun || !has_mp4a {
        return None;
    }

    Some(ParsedAudioTrack {
        track_id,
        timescale,
        language,
        raw_hdlr: raw_hdlr.unwrap_or_else(build_default_hdlr),
        raw_smhd: raw_smhd.unwrap_or_else(build_default_smhd),
        raw_dinf: raw_dinf.unwrap_or_else(build_default_dinf),
        raw_stsd: stsd,
        trex_defaults: Vec::new(),
    })
}

#[allow(clippy::too_many_arguments)]
fn extract_moof_samples(
    bytes: &[u8],
    moof: BoxSlice,
    next_mdat: Option<BoxSlice>,
    mdat_ranges: &[(usize, usize)],
    track_info: &ParsedAudioTrack,
    sample_durations: &mut Vec<u32>,
    sample_sizes: &mut Vec<u32>,
    chunks: &mut Vec<(u32, u32)>,
    flat_mdat: &mut Vec<u8>,
) -> Result<(), SpotCensorError> {
    let trafs: Vec<BoxSlice> = iter_boxes(bytes, moof.start + moof.header_len, moof.end)
        .into_iter()
        .filter(|b| &b.box_type == b"traf")
        .collect();
    if trafs.is_empty() {
        return Ok(());
    }

    let mut mdat_cursor = next_mdat.map(|m| m.start + m.header_len);
    let mut prev_traf_end: Option<usize> = None;

    for traf in trafs {
        let tchildren = iter_boxes(bytes, traf.start + traf.header_len, traf.end);
        let Some(tfhd) = tchildren.iter().find(|b| &b.box_type == b"tfhd") else {
            continue;
        };
        let tfhd_body = tfhd.body(bytes);
        if tfhd_body.len() < 8 {
            continue;
        }
        let tf_flags = read_u32_be(tfhd_body, 0).unwrap_or(0);
        let tf_track_id = read_u32_be(tfhd_body, 4).unwrap_or(0);
        let is_target_track = tf_track_id == track_info.track_id;

        let mut pos = 8usize;
        let base_data_offset = if (tf_flags & 0x000001) != 0 {
            let v = read_u64_be(tfhd_body, pos).ok_or_else(|| {
                SpotCensorError::InvalidAudio("truncated tfhd base_data_offset".to_string())
            })?;
            pos += 8;
            let off = usize::try_from(v).map_err(|_| {
                SpotCensorError::InvalidAudio("fMP4 base_data_offset overflow".to_string())
            })?;
            Some(off)
        } else {
            None
        };
        if (tf_flags & 0x000002) != 0 {
            pos += 4;
        }
        let tf_default_dur = if (tf_flags & 0x000008) != 0 {
            let v = read_u32_be(tfhd_body, pos);
            pos += 4;
            v
        } else {
            None
        };
        let tf_default_size = if (tf_flags & 0x000010) != 0 {
            let v = read_u32_be(tfhd_body, pos);
            pos += 4;
            v
        } else {
            None
        };
        let _ = pos;

        let trex = track_info
            .trex_defaults
            .iter()
            .find(|t| t.track_id == tf_track_id)
            .or_else(|| track_info.trex_defaults.first());

        let default_dur = tf_default_dur
            .filter(|&d| d > 0)
            .or_else(|| trex.map(|t| t.default_sample_duration).filter(|&d| d > 0))
            .unwrap_or(1024);
        let default_size = tf_default_size
            .filter(|&s| s > 0)
            .or_else(|| trex.map(|t| t.default_sample_size).filter(|&s| s > 0))
            .unwrap_or(0);

        let default_base_is_moof = (tf_flags & 0x020000) != 0;
        let base_anchor = if let Some(bdo) = base_data_offset {
            bdo
        } else if default_base_is_moof {
            moof.start
        } else {
            prev_traf_end.unwrap_or(moof.start)
        };

        let mut traf_cursor: Option<usize> = base_data_offset.or(prev_traf_end).or(mdat_cursor);

        for trun in tchildren.iter().filter(|b| &b.box_type == b"trun") {
            let body = trun.body(bytes);
            if body.len() < 8 {
                continue;
            }
            let flags = read_u32_be(body, 0).unwrap_or(0);
            let sample_count = read_u32_be(body, 4).unwrap_or(0);
            if sample_count == 0 {
                continue;
            }
            let mut rpos = 8usize;
            let data_offset = if (flags & 0x000001) != 0 {
                let v = read_i32_be(body, rpos).ok_or_else(|| {
                    SpotCensorError::InvalidAudio("truncated trun data_offset".to_string())
                })?;
                rpos += 4;
                Some(v)
            } else {
                None
            };
            if (flags & 0x000004) != 0 {
                if rpos + 4 > body.len() {
                    return Err(SpotCensorError::InvalidAudio(
                        "truncated trun first_sample_flags".to_string(),
                    ));
                }
                rpos += 4;
            }

            let count_usize = sample_count as usize;
            if count_usize > MAX_REMUX_SAMPLES
                || (is_target_track
                    && sample_sizes.len().saturating_add(count_usize) > MAX_REMUX_SAMPLES)
            {
                return Err(SpotCensorError::InvalidAudio(
                    "fMP4 exceeds maximum sample count".to_string(),
                ));
            }
            let entry_size = usize::from((flags & 0x000100) != 0) * 4
                + usize::from((flags & 0x000200) != 0) * 4
                + usize::from((flags & 0x000400) != 0) * 4
                + usize::from((flags & 0x000800) != 0) * 4;
            let remaining = body.len().saturating_sub(rpos);
            if count_usize
                .checked_mul(entry_size)
                .is_none_or(|need| need > remaining)
            {
                return Err(SpotCensorError::InvalidAudio(
                    "truncated trun sample table".to_string(),
                ));
            }

            let mut trun_durs = if is_target_track {
                Vec::with_capacity(count_usize)
            } else {
                Vec::new()
            };
            let mut trun_sizes = if is_target_track {
                Vec::with_capacity(count_usize)
            } else {
                Vec::new()
            };
            let mut trun_bytes: usize = 0;

            for _ in 0..sample_count {
                let dur = if (flags & 0x000100) != 0 {
                    let v = read_u32_be(body, rpos).ok_or_else(|| {
                        SpotCensorError::InvalidAudio("truncated trun sample duration".to_string())
                    })?;
                    rpos += 4;
                    if v > 0 { v } else { default_dur }
                } else {
                    default_dur
                };
                let sz = if (flags & 0x000200) != 0 {
                    let v = read_u32_be(body, rpos).ok_or_else(|| {
                        SpotCensorError::InvalidAudio("truncated trun sample size".to_string())
                    })?;
                    rpos += 4;
                    v
                } else {
                    default_size
                };
                if (flags & 0x000400) != 0 {
                    rpos += 4;
                }
                if (flags & 0x000800) != 0 {
                    rpos += 4;
                }
                if is_target_track && sz == 0 {
                    return Err(SpotCensorError::InvalidAudio(
                        "fMP4 sample has zero byte size".to_string(),
                    ));
                }
                trun_bytes = trun_bytes.checked_add(sz as usize).ok_or_else(|| {
                    SpotCensorError::InvalidAudio("fMP4 trun byte size overflow".to_string())
                })?;
                if is_target_track {
                    trun_durs.push(dur);
                    trun_sizes.push(sz);
                }
            }

            let payload_start = if let Some(off) = data_offset {
                base_anchor
                    .checked_add_signed(off as isize)
                    .ok_or_else(|| {
                        SpotCensorError::InvalidAudio(
                            "fMP4 trun data_offset before start of file".to_string(),
                        )
                    })?
            } else {
                traf_cursor.ok_or_else(|| {
                    SpotCensorError::InvalidAudio("fMP4 trun missing mdat offset".to_string())
                })?
            };

            let payload_end = payload_start.checked_add(trun_bytes).ok_or_else(|| {
                SpotCensorError::InvalidAudio("fMP4 trun payload overflow".to_string())
            })?;
            if payload_end > bytes.len() {
                return Err(SpotCensorError::InvalidAudio(
                    "fMP4 trun payload exceeds file length".to_string(),
                ));
            }

            if is_target_track {
                if !mdat_ranges
                    .iter()
                    .any(|&(s, e)| payload_start >= s && payload_end <= e)
                {
                    return Err(SpotCensorError::InvalidAudio(
                        "fMP4 trun sample slice outside mdat".to_string(),
                    ));
                }
                let chunk_offset_in_mdat = u32::try_from(flat_mdat.len()).map_err(|_| {
                    SpotCensorError::InvalidAudio("remuxed M4A exceeds 4 GiB".to_string())
                })?;
                chunks.push((sample_count, chunk_offset_in_mdat));
                flat_mdat.extend_from_slice(&bytes[payload_start..payload_end]);
                sample_durations.extend_from_slice(&trun_durs);
                sample_sizes.extend_from_slice(&trun_sizes);
            }

            traf_cursor = Some(payload_end);
            mdat_cursor = Some(payload_end);
            prev_traf_end = Some(payload_end);
        }
    }

    Ok(())
}

fn wrap_box(tag: &[u8; 4], payload: &[u8]) -> Result<Vec<u8>, SpotCensorError> {
    let total = 8usize.checked_add(payload.len()).ok_or_else(|| {
        SpotCensorError::InvalidAudio("MP4 box length overflow".to_string())
    })?;
    let size = u32::try_from(total).map_err(|_| {
        SpotCensorError::InvalidAudio("MP4 box exceeds 4 GiB limit".to_string())
    })?;
    let mut out = Vec::with_capacity(total);
    out.extend_from_slice(&size.to_be_bytes());
    out.extend_from_slice(tag);
    out.extend_from_slice(payload);
    Ok(out)
}

fn wrap_box_unchecked(tag: &[u8; 4], payload: &[u8]) -> Vec<u8> {
    let size = (8 + payload.len()) as u32;
    let mut out = Vec::with_capacity(size as usize);
    out.extend_from_slice(&size.to_be_bytes());
    out.extend_from_slice(tag);
    out.extend_from_slice(payload);
    out
}

fn build_ftyp_m4a() -> Result<Vec<u8>, SpotCensorError> {
    let mut payload = Vec::with_capacity(20);
    payload.extend_from_slice(b"M4A ");
    payload.extend_from_slice(&0u32.to_be_bytes());
    payload.extend_from_slice(b"M4A ");
    payload.extend_from_slice(b"mp42");
    payload.extend_from_slice(b"isom");
    wrap_box(b"ftyp", &payload)
}

fn build_default_hdlr() -> Vec<u8> {
    let mut payload = Vec::with_capacity(37);
    payload.extend_from_slice(&0u32.to_be_bytes());
    payload.extend_from_slice(&0u32.to_be_bytes());
    payload.extend_from_slice(b"soun");
    payload.extend_from_slice(&[0u8; 12]);
    payload.extend_from_slice(b"SoundHandler\0");
    wrap_box_unchecked(b"hdlr", &payload)
}

fn build_default_smhd() -> Vec<u8> {
    wrap_box_unchecked(b"smhd", &[0u8; 8])
}

fn build_default_dinf() -> Vec<u8> {
    let url_box = wrap_box_unchecked(b"url ", &[0, 0, 0, 1]);
    let mut dref_payload = Vec::with_capacity(8 + url_box.len());
    dref_payload.extend_from_slice(&0u32.to_be_bytes());
    dref_payload.extend_from_slice(&1u32.to_be_bytes());
    dref_payload.extend_from_slice(&url_box);
    let dref = wrap_box_unchecked(b"dref", &dref_payload);
    wrap_box_unchecked(b"dinf", &dref)
}

fn build_stts(durations: &[u32]) -> Result<Vec<u8>, SpotCensorError> {
    let mut runs: Vec<(u32, u32)> = Vec::new();
    for &dur in durations {
        if let Some(last) = runs.last_mut() {
            if last.1 == dur {
                last.0 += 1;
                continue;
            }
        }
        runs.push((1, dur));
    }
    let entry_count = u32::try_from(runs.len()).map_err(|_| {
        SpotCensorError::InvalidAudio("stts entry count overflow".to_string())
    })?;
    let mut payload = Vec::with_capacity(8 + runs.len() * 8);
    payload.extend_from_slice(&0u32.to_be_bytes());
    payload.extend_from_slice(&entry_count.to_be_bytes());
    for (count, delta) in runs {
        payload.extend_from_slice(&count.to_be_bytes());
        payload.extend_from_slice(&delta.to_be_bytes());
    }
    wrap_box(b"stts", &payload)
}

fn build_stsc(chunks: &[(u32, u32)]) -> Result<Vec<u8>, SpotCensorError> {
    let mut runs: Vec<(u32, u32)> = Vec::new();
    for (idx, &(samples_in_chunk, _)) in chunks.iter().enumerate() {
        let first_chunk = u32::try_from(idx + 1).map_err(|_| {
            SpotCensorError::InvalidAudio("stsc chunk index overflow".to_string())
        })?;
        if let Some(last) = runs.last() {
            if last.1 == samples_in_chunk {
                continue;
            }
        }
        runs.push((first_chunk, samples_in_chunk));
    }
    let entry_count = u32::try_from(runs.len()).map_err(|_| {
        SpotCensorError::InvalidAudio("stsc entry count overflow".to_string())
    })?;
    let mut payload = Vec::with_capacity(8 + runs.len() * 12);
    payload.extend_from_slice(&0u32.to_be_bytes());
    payload.extend_from_slice(&entry_count.to_be_bytes());
    for (first_chunk, spc) in runs {
        payload.extend_from_slice(&first_chunk.to_be_bytes());
        payload.extend_from_slice(&spc.to_be_bytes());
        payload.extend_from_slice(&1u32.to_be_bytes());
    }
    wrap_box(b"stsc", &payload)
}

fn build_stsz(sizes: &[u32]) -> Result<Vec<u8>, SpotCensorError> {
    let sample_count = u32::try_from(sizes.len()).map_err(|_| {
        SpotCensorError::InvalidAudio("stsz sample count overflow".to_string())
    })?;
    let mut payload = Vec::with_capacity(12 + sizes.len() * 4);
    payload.extend_from_slice(&0u32.to_be_bytes());
    payload.extend_from_slice(&0u32.to_be_bytes());
    payload.extend_from_slice(&sample_count.to_be_bytes());
    for &sz in sizes {
        payload.extend_from_slice(&sz.to_be_bytes());
    }
    wrap_box(b"stsz", &payload)
}

fn build_stco(offsets: &[u32]) -> Result<Vec<u8>, SpotCensorError> {
    let entry_count = u32::try_from(offsets.len()).map_err(|_| {
        SpotCensorError::InvalidAudio("stco entry count overflow".to_string())
    })?;
    let mut payload = Vec::with_capacity(8 + offsets.len() * 4);
    payload.extend_from_slice(&0u32.to_be_bytes());
    payload.extend_from_slice(&entry_count.to_be_bytes());
    for &off in offsets {
        payload.extend_from_slice(&off.to_be_bytes());
    }
    wrap_box(b"stco", &payload)
}

fn build_mvhd(movie_dur_ms: u64) -> Result<Vec<u8>, SpotCensorError> {
    let dur32 = movie_dur_ms.min(u64::from(u32::MAX)) as u32;
    let mut payload = Vec::with_capacity(100);
    payload.extend_from_slice(&0u32.to_be_bytes()); // version + flags
    payload.extend_from_slice(&0u32.to_be_bytes()); // creation_time
    payload.extend_from_slice(&0u32.to_be_bytes()); // modification_time
    payload.extend_from_slice(&1000u32.to_be_bytes()); // timescale = 1000
    payload.extend_from_slice(&dur32.to_be_bytes());
    payload.extend_from_slice(&0x0001_0000u32.to_be_bytes()); // rate = 1.0
    payload.extend_from_slice(&0x0100u16.to_be_bytes()); // volume = 1.0
    payload.extend_from_slice(&[0u8; 10]); // reserved
    let matrix: [u32; 9] = [0x0001_0000, 0, 0, 0, 0x0001_0000, 0, 0, 0, 0x4000_0000];
    for m in matrix {
        payload.extend_from_slice(&m.to_be_bytes());
    }
    payload.extend_from_slice(&[0u8; 24]); // pre_defined
    payload.extend_from_slice(&2u32.to_be_bytes()); // next_track_id
    wrap_box(b"mvhd", &payload)
}

fn build_tkhd(movie_dur_ms: u64) -> Result<Vec<u8>, SpotCensorError> {
    let dur32 = movie_dur_ms.min(u64::from(u32::MAX)) as u32;
    let mut payload = Vec::with_capacity(84);
    payload.extend_from_slice(&3u32.to_be_bytes()); // version=0, flags=3 (enabled + in_movie)
    payload.extend_from_slice(&0u32.to_be_bytes()); // creation_time
    payload.extend_from_slice(&0u32.to_be_bytes()); // modification_time
    payload.extend_from_slice(&1u32.to_be_bytes()); // track_id = 1
    payload.extend_from_slice(&0u32.to_be_bytes()); // reserved
    payload.extend_from_slice(&dur32.to_be_bytes());
    payload.extend_from_slice(&[0u8; 8]); // reserved
    payload.extend_from_slice(&0u16.to_be_bytes()); // layer
    payload.extend_from_slice(&0u16.to_be_bytes()); // alternate_group
    payload.extend_from_slice(&0x0100u16.to_be_bytes()); // volume = 1.0
    payload.extend_from_slice(&0u16.to_be_bytes()); // reserved
    let matrix: [u32; 9] = [0x0001_0000, 0, 0, 0, 0x0001_0000, 0, 0, 0, 0x4000_0000];
    for m in matrix {
        payload.extend_from_slice(&m.to_be_bytes());
    }
    payload.extend_from_slice(&0u32.to_be_bytes()); // width
    payload.extend_from_slice(&0u32.to_be_bytes()); // height
    wrap_box(b"tkhd", &payload)
}

fn build_mdhd(timescale: u32, total_media_dur: u64, language: u16) -> Result<Vec<u8>, SpotCensorError> {
    if total_media_dur > u64::from(u32::MAX) {
        let mut payload = Vec::with_capacity(36);
        payload.extend_from_slice(&0x0100_0000u32.to_be_bytes()); // version=1
        payload.extend_from_slice(&0u64.to_be_bytes());
        payload.extend_from_slice(&0u64.to_be_bytes());
        payload.extend_from_slice(&timescale.to_be_bytes());
        payload.extend_from_slice(&total_media_dur.to_be_bytes());
        payload.extend_from_slice(&language.to_be_bytes());
        payload.extend_from_slice(&0u16.to_be_bytes());
        wrap_box(b"mdhd", &payload)
    } else {
        let mut payload = Vec::with_capacity(24);
        payload.extend_from_slice(&0u32.to_be_bytes()); // version=0
        payload.extend_from_slice(&0u32.to_be_bytes());
        payload.extend_from_slice(&0u32.to_be_bytes());
        payload.extend_from_slice(&timescale.to_be_bytes());
        payload.extend_from_slice(&(total_media_dur as u32).to_be_bytes());
        payload.extend_from_slice(&language.to_be_bytes());
        payload.extend_from_slice(&0u16.to_be_bytes());
        wrap_box(b"mdhd", &payload)
    }
}

fn build_flat_moov(
    track: &ParsedAudioTrack,
    total_media_dur: u64,
    movie_dur_ms: u64,
    stts: &[u8],
    stsc: &[u8],
    stsz: &[u8],
    stco: &[u8],
) -> Result<Vec<u8>, SpotCensorError> {
    let mut stbl_payload =
        Vec::with_capacity(track.raw_stsd.len() + stts.len() + stsc.len() + stsz.len() + stco.len());
    stbl_payload.extend_from_slice(&track.raw_stsd);
    stbl_payload.extend_from_slice(stts);
    stbl_payload.extend_from_slice(stsc);
    stbl_payload.extend_from_slice(stsz);
    stbl_payload.extend_from_slice(stco);
    let stbl = wrap_box(b"stbl", &stbl_payload)?;

    let mut minf_payload =
        Vec::with_capacity(track.raw_smhd.len() + track.raw_dinf.len() + stbl.len());
    minf_payload.extend_from_slice(&track.raw_smhd);
    minf_payload.extend_from_slice(&track.raw_dinf);
    minf_payload.extend_from_slice(&stbl);
    let minf = wrap_box(b"minf", &minf_payload)?;

    let mdhd = build_mdhd(track.timescale, total_media_dur, track.language)?;
    let mut mdia_payload = Vec::with_capacity(mdhd.len() + track.raw_hdlr.len() + minf.len());
    mdia_payload.extend_from_slice(&mdhd);
    mdia_payload.extend_from_slice(&track.raw_hdlr);
    mdia_payload.extend_from_slice(&minf);
    let mdia = wrap_box(b"mdia", &mdia_payload)?;

    let tkhd = build_tkhd(movie_dur_ms)?;
    let mut trak_payload = Vec::with_capacity(tkhd.len() + mdia.len());
    trak_payload.extend_from_slice(&tkhd);
    trak_payload.extend_from_slice(&mdia);
    let trak = wrap_box(b"trak", &trak_payload)?;

    let mvhd = build_mvhd(movie_dur_ms)?;
    let mut moov_payload = Vec::with_capacity(mvhd.len() + trak.len());
    moov_payload.extend_from_slice(&mvhd);
    moov_payload.extend_from_slice(&trak);
    wrap_box(b"moov", &moov_payload)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn build_synthetic_stsd() -> Vec<u8> {
        let esds = wrap_box_unchecked(
            b"esds",
            &[
                0, 0, 0, 0, // version + flags
                0x03, 0x19, 0x00, 0x01, 0x00, // ES_Descriptor
                0x04, 0x11, 0x40, 0x15, 0x00, 0x00, 0x00, 0x00, 0x02, 0x71, 0x00, 0x00, 0x02,
                0x71, 0x00, // DecoderConfigDescriptor (AAC-LC)
                0x05, 0x02, 0x12, 0x10, // DecoderSpecificInfo (44.1kHz stereo)
                0x06, 0x01, 0x02, // SLConfigDescriptor
            ],
        );
        let mut mp4a_payload = Vec::new();
        mp4a_payload.extend_from_slice(&[0u8; 6]);
        mp4a_payload.extend_from_slice(&1u16.to_be_bytes());
        mp4a_payload.extend_from_slice(&[0u8; 8]);
        mp4a_payload.extend_from_slice(&2u16.to_be_bytes());
        mp4a_payload.extend_from_slice(&16u16.to_be_bytes());
        mp4a_payload.extend_from_slice(&[0u8; 4]);
        mp4a_payload.extend_from_slice(&(44100u32 << 16).to_be_bytes());
        mp4a_payload.extend_from_slice(&esds);
        let mp4a = wrap_box_unchecked(b"mp4a", &mp4a_payload);

        let mut stsd_payload = Vec::new();
        stsd_payload.extend_from_slice(&0u32.to_be_bytes());
        stsd_payload.extend_from_slice(&1u32.to_be_bytes());
        stsd_payload.extend_from_slice(&mp4a);
        wrap_box_unchecked(b"stsd", &stsd_payload)
    }

    fn build_synthetic_fmp4(sample_a: &[u8], sample_b: &[u8]) -> Vec<u8> {
        let ftyp = wrap_box_unchecked(b"ftyp", b"iso5\x00\x00\x00\x00iso5mp41");

        let mvhd = build_mvhd(0).unwrap();
        let tkhd = build_tkhd(0).unwrap();
        let mdhd = build_mdhd(44_100, 0, 0x55C4).unwrap();
        let hdlr = build_default_hdlr();
        let smhd = build_default_smhd();
        let dinf = build_default_dinf();
        let stsd = build_synthetic_stsd();
        let stts = build_stts(&[]).unwrap();
        let stsc = build_stsc(&[]).unwrap();
        let stsz = build_stsz(&[]).unwrap();
        let stco = build_stco(&[]).unwrap();
        let mut stbl_p = Vec::new();
        stbl_p.extend_from_slice(&stsd);
        stbl_p.extend_from_slice(&stts);
        stbl_p.extend_from_slice(&stsc);
        stbl_p.extend_from_slice(&stsz);
        stbl_p.extend_from_slice(&stco);
        let stbl = wrap_box_unchecked(b"stbl", &stbl_p);
        let mut minf_p = Vec::new();
        minf_p.extend_from_slice(&smhd);
        minf_p.extend_from_slice(&dinf);
        minf_p.extend_from_slice(&stbl);
        let minf = wrap_box_unchecked(b"minf", &minf_p);
        let mut mdia_p = Vec::new();
        mdia_p.extend_from_slice(&mdhd);
        mdia_p.extend_from_slice(&hdlr);
        mdia_p.extend_from_slice(&minf);
        let mdia = wrap_box_unchecked(b"mdia", &mdia_p);
        let mut trak_p = Vec::new();
        trak_p.extend_from_slice(&tkhd);
        trak_p.extend_from_slice(&mdia);
        let trak = wrap_box_unchecked(b"trak", &trak_p);

        let mut trex_p = Vec::new();
        trex_p.extend_from_slice(&0u32.to_be_bytes());
        trex_p.extend_from_slice(&1u32.to_be_bytes());
        trex_p.extend_from_slice(&1u32.to_be_bytes());
        trex_p.extend_from_slice(&1024u32.to_be_bytes());
        trex_p.extend_from_slice(&0u32.to_be_bytes());
        trex_p.extend_from_slice(&0u32.to_be_bytes());
        let trex = wrap_box_unchecked(b"trex", &trex_p);
        let mvex = wrap_box_unchecked(b"mvex", &trex);

        let mut moov_p = Vec::new();
        moov_p.extend_from_slice(&mvhd);
        moov_p.extend_from_slice(&trak);
        moov_p.extend_from_slice(&mvex);
        let moov = wrap_box_unchecked(b"moov", &moov_p);

        let styp = wrap_box_unchecked(b"styp", b"msdh\x00\x00\x00\x00msdh");
        let sidx = wrap_box_unchecked(b"sidx", &[0u8; 24]);

        let mfhd = wrap_box_unchecked(b"mfhd", &[0, 0, 0, 0, 0, 0, 0, 1]);
        let mut tfhd_p = Vec::new();
        tfhd_p.extend_from_slice(&0x020008u32.to_be_bytes());
        tfhd_p.extend_from_slice(&1u32.to_be_bytes());
        tfhd_p.extend_from_slice(&1024u32.to_be_bytes());
        let tfhd = wrap_box_unchecked(b"tfhd", &tfhd_p);

        let mut trun_p = Vec::new();
        trun_p.extend_from_slice(&0x000201u32.to_be_bytes());
        trun_p.extend_from_slice(&2u32.to_be_bytes());
        let placeholder_data_off_idx = trun_p.len();
        trun_p.extend_from_slice(&0i32.to_be_bytes());
        trun_p.extend_from_slice(&(sample_a.len() as u32).to_be_bytes());
        trun_p.extend_from_slice(&(sample_b.len() as u32).to_be_bytes());
        let trun_len = 8 + trun_p.len();
        let traf_len = 8 + tfhd.len() + trun_len;
        let moof_len = 8 + mfhd.len() + traf_len;
        let data_off = (moof_len + 8) as i32;
        trun_p[placeholder_data_off_idx..placeholder_data_off_idx + 4]
            .copy_from_slice(&data_off.to_be_bytes());

        let trun = wrap_box_unchecked(b"trun", &trun_p);
        let mut traf_p = Vec::new();
        traf_p.extend_from_slice(&tfhd);
        traf_p.extend_from_slice(&trun);
        let traf = wrap_box_unchecked(b"traf", &traf_p);
        let mut moof_p = Vec::new();
        moof_p.extend_from_slice(&mfhd);
        moof_p.extend_from_slice(&traf);
        let moof = wrap_box_unchecked(b"moof", &moof_p);

        let mut mdat_p = Vec::new();
        mdat_p.extend_from_slice(sample_a);
        mdat_p.extend_from_slice(sample_b);
        let mdat = wrap_box_unchecked(b"mdat", &mdat_p);

        let mut out = Vec::new();
        out.extend_from_slice(&ftyp);
        out.extend_from_slice(&moov);
        out.extend_from_slice(&styp);
        out.extend_from_slice(&sidx);
        out.extend_from_slice(&moof);
        out.extend_from_slice(&mdat);
        out
    }

    #[test]
    fn remuxes_fragmented_mp4_to_flat_m4a_and_preserves_offsets_after_tagging() {
        let sample_a = b"AAC_FRAME_ALPHA_001";
        let sample_b = b"AAC_FRAME_BETA_00222";
        let fmp4 = build_synthetic_fmp4(sample_a, sample_b);
        assert!(is_fragmented_mp4(&fmp4));

        let flat = normalize_m4a_bytes(fmp4).expect("remux should succeed");
        assert!(!is_fragmented_mp4(&flat));
        assert_eq!(&flat[4..12], b"ftypM4A ");

        let tmp_dir = std::env::temp_dir();
        let tmp_file = tmp_dir.join(format!("spotcensor_remux_test_{}.m4a", std::process::id()));
        std::fs::write(&tmp_file, &flat).expect("write temp m4a");

        let mut tag = mp4ameta::Tag::read_from_path(&tmp_file).expect("mp4ameta reads flat m4a");
        tag.set_title("Test Title (*)");
        tag.set_artist("Test Artist");
        tag.set_album("Test Album");
        tag.write_to_path(&tmp_file).expect("mp4ameta writes tags");

        let tagged_bytes = std::fs::read(&tmp_file).expect("read tagged m4a");
        let _ = std::fs::remove_file(&tmp_file);

        let read_back = mp4ameta::Tag::read_from(&mut std::io::Cursor::new(&tagged_bytes))
            .expect("re-read tagged m4a");
        assert_eq!(read_back.title(), Some("Test Title (*)"));
        assert_eq!(read_back.artist(), Some("Test Artist"));
        assert_eq!(read_back.album(), Some("Test Album"));

        // Verify stco chunk offset still points directly at sample_a + sample_b after mp4ameta shift.
        let stco_pos = tagged_bytes
            .windows(4)
            .position(|w| w == b"stco")
            .expect("stco present");
        let chunk_offset = read_u32_be(&tagged_bytes, stco_pos + 12).expect("chunk0 offset") as usize;
        let mut expected = Vec::new();
        expected.extend_from_slice(sample_a);
        expected.extend_from_slice(sample_b);
        assert_eq!(
            &tagged_bytes[chunk_offset..chunk_offset + expected.len()],
            expected.as_slice()
        );
    }

    #[test]
    fn sidx_only_flat_m4a_is_not_treated_as_fragmented() {
        let mut flat = Vec::new();
        flat.extend_from_slice(&wrap_box_unchecked(b"ftyp", b"M4A \x00\x00\x00\x00M4A "));
        flat.extend_from_slice(&wrap_box_unchecked(b"sidx", &[0u8; 16]));
        flat.extend_from_slice(&wrap_box_unchecked(b"mdat", b"\x21\x00\x01"));
        assert!(!is_fragmented_mp4(&flat));
        let out = normalize_m4a_bytes(flat.clone()).expect("passes flat m4a");
        assert_eq!(out, flat);
    }

    #[test]
    fn remux_uses_trex_defaults_when_mvex_follows_trak() {
        let ftyp = wrap_box_unchecked(b"ftyp", b"iso5\x00\x00\x00\x01iso5");
        let tkhd = build_tkhd(0).unwrap();
        let mut mdhd_p = vec![0u8; 24];
        mdhd_p[12..16].copy_from_slice(&44100u32.to_be_bytes());
        let mdhd = wrap_box_unchecked(b"mdhd", &mdhd_p);
        let hdlr = build_default_hdlr();
        let smhd = build_default_smhd();
        let dinf = build_default_dinf();

        let mut esds = Vec::new();
        esds.extend_from_slice(&0u32.to_be_bytes());
        esds.extend_from_slice(&[0x03, 0x19, 0x00, 0x01, 0x00, 0x04, 0x11, 0x40, 0x15, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x05, 0x02, 0x12, 0x10, 0x06, 0x01, 0x02]);
        let esds_box = wrap_box_unchecked(b"esds", &esds);
        let mut mp4a_p = Vec::new();
        mp4a_p.extend_from_slice(&[0u8; 6]);
        mp4a_p.extend_from_slice(&1u16.to_be_bytes());
        mp4a_p.extend_from_slice(&[0u8; 8]);
        mp4a_p.extend_from_slice(&2u16.to_be_bytes());
        mp4a_p.extend_from_slice(&16u16.to_be_bytes());
        mp4a_p.extend_from_slice(&[0u8; 4]);
        mp4a_p.extend_from_slice(&(44100u32 << 16).to_be_bytes());
        mp4a_p.extend_from_slice(&esds_box);
        let mp4a = wrap_box_unchecked(b"mp4a", &mp4a_p);
        let mut stsd_p = vec![0u8; 8];
        stsd_p[4..8].copy_from_slice(&1u32.to_be_bytes());
        stsd_p.extend_from_slice(&mp4a);
        let stsd = wrap_box_unchecked(b"stsd", &stsd_p);
        let stbl = wrap_box_unchecked(b"stbl", &stsd);
        let minf = wrap_box_unchecked(b"minf", &[smhd, dinf, stbl].concat());
        let mdia = wrap_box_unchecked(b"mdia", &[mdhd, hdlr, minf].concat());
        let trak = wrap_box_unchecked(b"trak", &[tkhd, mdia].concat());

        // trex with default_sample_duration = 1024, default_sample_size = 4
        let mut trex_p = vec![0u8; 20];
        trex_p[4..8].copy_from_slice(&1u32.to_be_bytes());
        trex_p[8..12].copy_from_slice(&1u32.to_be_bytes());
        trex_p[12..16].copy_from_slice(&1024u32.to_be_bytes());
        trex_p[16..20].copy_from_slice(&4u32.to_be_bytes());
        let mvex = wrap_box_unchecked(b"mvex", &wrap_box_unchecked(b"trex", &trex_p));
        let moov = wrap_box_unchecked(b"moov", &[build_mvhd(0).unwrap(), trak, mvex].concat());

        // tfhd has ONLY track_id=1 (no default dur/size), trun has ONLY sample_count=2 (no per-sample sizes/durs)
        let mut tfhd_p = vec![0u8; 8];
        tfhd_p[4..8].copy_from_slice(&1u32.to_be_bytes());
        let tfhd = wrap_box_unchecked(b"tfhd", &tfhd_p);
        let mut trun_p = vec![0u8; 8];
        trun_p[4..8].copy_from_slice(&2u32.to_be_bytes());
        let trun = wrap_box_unchecked(b"trun", &trun_p);
        let traf = wrap_box_unchecked(b"traf", &[tfhd, trun].concat());
        let moof = wrap_box_unchecked(b"moof", &traf);
        let mdat = wrap_box_unchecked(b"mdat", b"\x11\x22\x33\x44\x55\x66\x77\x88");

        let mut fmp4 = Vec::new();
        fmp4.extend_from_slice(&ftyp);
        fmp4.extend_from_slice(&moov);
        fmp4.extend_from_slice(&moof);
        fmp4.extend_from_slice(&mdat);

        let flat = normalize_m4a_bytes(fmp4).expect("trex defaults resolve");
        assert!(!is_fragmented_mp4(&flat));
    }

    #[test]
    fn remux_rejects_huge_trun_sample_count_without_oom() {
        let mut fmp4 = build_synthetic_fmp4(b"\x21\x01", b"\x21\x02");
        let trun_pos = fmp4.windows(4).position(|w| w == b"trun").expect("trun");
        // Overwrite trun sample_count with u32::MAX
        fmp4[trun_pos + 8..trun_pos + 12].copy_from_slice(&u32::MAX.to_be_bytes());
        let err = normalize_m4a_bytes(fmp4).unwrap_err();
        assert!(err.to_string().contains("sample count"));
    }

    #[test]
    fn remux_rejects_huge_trun_sample_count_on_non_target_track() {
        let mut fmp4 = build_synthetic_fmp4(b"\x21\x01", b"\x21\x02");
        let tfhd_pos = fmp4.windows(4).position(|w| w == b"tfhd").expect("tfhd");
        // Set tfhd track_id to 2 (non-target track).
        fmp4[tfhd_pos + 8..tfhd_pos + 12].copy_from_slice(&2u32.to_be_bytes());
        let trun_pos = fmp4.windows(4).position(|w| w == b"trun").expect("trun");
        // Clear trun flags to 0 and set sample_count to u32::MAX.
        fmp4[trun_pos + 4..trun_pos + 8].copy_from_slice(&0u32.to_be_bytes());
        fmp4[trun_pos + 8..trun_pos + 12].copy_from_slice(&u32::MAX.to_be_bytes());
        let err = normalize_m4a_bytes(fmp4).unwrap_err();
        assert!(err.to_string().contains("sample count"));
    }
}
