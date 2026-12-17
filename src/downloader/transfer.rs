use super::*;

pub(super) fn download_bytes_fast_ctx(
    ctx: &DownloadCtx,
    url: &str,
    max_bytes: usize,
) -> Result<(Vec<u8>, AudioFormat), SpotCensorError> {
    const FIRST_CHUNK: u64 = 512 * 1024;
    const EXTRA_WORKERS: usize = 3;
    const MIN_PARALLEL_REMAINING: u64 = 512 * 1024;

    if ctx.is_cancelled() {
        return Err(SpotCensorError::Http("download cancelled".to_string()));
    }
    ctx.check_deadline()?;
    ctx.yield_to_foreground()?;

    let first_range = format!("bytes=0-{}", FIRST_CHUNK - 1);
    let resp = crate::db::safe_get(&ctx.agent, url, &[("Range", &first_range)])?;

    match resp.status() {
        200 => read_validated_stream(resp.into_reader(), max_bytes, ctx),
        206 => {
            let range = resp.header("Content-Range").and_then(parse_content_range);
            let Some((0, end, total)) = range.filter(|&(_, end, _)| end < FIRST_CHUNK) else {
                drop(resp);
                return download_bytes_ctx(ctx, url, max_bytes);
            };
            if total > max_bytes as u64 {
                return Err(SpotCensorError::InvalidAudio(
                    "downloaded payload exceeds 64 MiB limit".to_string(),
                ));
            }

            let mut chunk0 = Vec::with_capacity(FIRST_CHUNK as usize);
            read_chunked_into(resp.into_reader(), &mut chunk0, FIRST_CHUNK as usize, ctx)?;
            if chunk0.len() as u64 != end + 1 {
                return download_bytes_ctx(ctx, url, max_bytes);
            }
            let fmt = detect_audio_format(&chunk0)?;

            let start = chunk0.len() as u64;
            if start >= total {
                validate_decoded_payload(fmt, &chunk0)?;
                return Ok((chunk0, fmt));
            }

            let remaining = total - start;
            let workers = if remaining >= MIN_PARALLEL_REMAINING {
                EXTRA_WORKERS
            } else {
                1
            }
            .min(remaining as usize);

            let base = remaining / (workers as u64);
            let rem = remaining % (workers as u64);
            let mut ranges = Vec::with_capacity(workers);
            let mut cursor = start;
            for idx in 0..workers {
                let len = base + if (idx as u64) < rem { 1 } else { 0 };
                let end = cursor + len - 1;
                ranges.push((cursor, end));
                cursor = end + 1;
            }

            let parts: Vec<Option<Vec<u8>>> = std::thread::scope(|scope| {
                let handles: Vec<_> = ranges
                    .iter()
                    .map(|&(s, e)| {
                        scope.spawn(move || -> Option<Vec<u8>> {
                            if ctx.is_cancelled() || ctx.check_deadline().is_err() {
                                return None;
                            }
                            let expected = (e - s + 1) as usize;
                            let range_val = format!("bytes={s}-{e}");
                            let r = crate::db::safe_get(&ctx.agent, url, &[("Range", &range_val)])
                                .ok()?;
                            if r.status() != 206
                                || r.header("Content-Range").and_then(parse_content_range)
                                    != Some((s, e, total))
                            {
                                return None;
                            }
                            let mut buf = Vec::with_capacity(expected);
                            read_chunked_into(r.into_reader(), &mut buf, expected, ctx).ok()?;
                            if buf.len() == expected {
                                Some(buf)
                            } else {
                                None
                            }
                        })
                    })
                    .collect();

                handles
                    .into_iter()
                    .map(|h| h.join().ok().flatten())
                    .collect()
            });

            if ctx.is_cancelled() {
                return Err(SpotCensorError::Http("download cancelled".to_string()));
            }
            ctx.check_deadline()?;
            if parts.iter().any(Option::is_none) {
                if ctx
                    .remaining_budget()
                    .is_some_and(|rem| rem < Duration::from_secs(10))
                {
                    return Err(SpotCensorError::Http(
                        "ranged download stalled on mirror".to_string(),
                    ));
                }
                return download_bytes_ctx(ctx, url, max_bytes);
            }

            let mut out = Vec::with_capacity(total as usize);
            out.extend_from_slice(&chunk0);
            for part in parts.into_iter().flatten() {
                out.extend_from_slice(&part);
            }
            validate_decoded_payload(fmt, &out)?;
            Ok((out, fmt))
        }
        _ => {
            drop(resp);
            download_bytes_ctx(ctx, url, max_bytes)
        }
    }
}

fn download_bytes_ctx(
    ctx: &DownloadCtx,
    url: &str,
    max_bytes: usize,
) -> Result<(Vec<u8>, AudioFormat), SpotCensorError> {
    if ctx.is_cancelled() {
        return Err(SpotCensorError::Http("download cancelled".to_string()));
    }
    ctx.check_deadline()?;
    ctx.yield_to_foreground()?;
    let resp = crate::db::safe_get(&ctx.agent, url, &[])?;
    read_validated_stream(resp.into_reader(), max_bytes, ctx)
}

fn read_chunked_into<R: Read>(
    mut reader: R,
    buf: &mut Vec<u8>,
    limit: usize,
    ctx: &DownloadCtx,
) -> Result<(), SpotCensorError> {
    let mut chunk = [0u8; 32 * 1024];
    loop {
        if ctx.is_cancelled() {
            return Err(SpotCensorError::Http("download cancelled".to_string()));
        }
        ctx.check_deadline()?;
        ctx.yield_to_foreground()?;
        let max_read = ((limit + 1).saturating_sub(buf.len())).min(chunk.len());
        if max_read == 0 {
            break;
        }
        let n = reader.read(&mut chunk[..max_read])?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..n]);
        if buf.len() > limit {
            return Err(SpotCensorError::InvalidAudio(
                "downloaded payload exceeds limit".to_string(),
            ));
        }
    }
    Ok(())
}

fn read_validated_stream<R: Read>(
    mut reader: R,
    max_bytes: usize,
    ctx: &DownloadCtx,
) -> Result<(Vec<u8>, AudioFormat), SpotCensorError> {
    let mut prefix = [0u8; 16];
    let mut prefix_len = 0usize;
    while prefix_len < prefix.len() {
        if ctx.is_cancelled() {
            return Err(SpotCensorError::Http("download cancelled".to_string()));
        }
        ctx.check_deadline()?;
        let n = reader.read(&mut prefix[prefix_len..])?;
        if n == 0 {
            break;
        }
        prefix_len += n;
    }

    let fmt = detect_audio_format(&prefix[..prefix_len])?;
    let mut buf = Vec::new();
    buf.extend_from_slice(&prefix[..prefix_len]);
    read_chunked_into(reader, &mut buf, max_bytes, ctx)?;
    validate_decoded_payload(fmt, &buf)?;
    Ok((buf, fmt))
}

pub(super) fn parse_content_range(header: &str) -> Option<(u64, u64, u64)> {
    let (unit, rest) = header.trim().split_once(' ')?;
    if !unit.eq_ignore_ascii_case("bytes") {
        return None;
    }
    let (range, total) = rest.split_once('/')?;
    let (start, end) = range.split_once('-')?;
    let (start, end, total) = (start.parse().ok()?, end.parse().ok()?, total.parse().ok()?);
    (start <= end && end < total).then_some((start, end, total))
}
