# -*- coding: utf-8 -*-
"""Запись аудиогида нейроголосом Microsoft (утилита edge-tts).

Каждый абзац текста остановки сохраняется отдельным файлом audio/<id>-<N>.mp3,
поэтому приложение подсвечивает абзацы и ставит паузу так же, как при синтезе речи.

Запуск из папки путеводителя:
    python tools/make_audio.py                 # голос Светлана, темп -5 %
    python tools/make_audio.py --voice ru-RU-DmitryNeural --rate +0%
    python tools/make_audio.py --force         # перезаписать существующие файлы

Требования: Python 3.8+, пакет edge-tts (pip install edge-tts), Node.js — чтобы
прочитать тексты из js/data.js, и доступ к сети при записи.
"""
import argparse
import asyncio
import json
import os
import subprocess
import sys
import time
from datetime import date

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA_JS = os.path.join(ROOT, 'js', 'data.js')
AUDIO_DIR = os.path.join(ROOT, 'audio')


def load_stops():
    """Читает тексты остановок из js/data.js через Node.js."""
    script = "global.window={};require(%r);process.stdout.write(JSON.stringify(window.HERMITAGE.stops));" % DATA_JS
    out = subprocess.run(['node', '-e', script], capture_output=True, text=True, encoding='utf-8', check=True)
    return json.loads(out.stdout)


async def synthesize(text, voice, rate, pitch, path):
    import edge_tts
    await edge_tts.Communicate(text, voice, rate=rate, pitch=pitch).save(path)


def synthesize_with_retry(text, args, path):
    """Записывает файл с повторами: сервис временно отказывает при частых запросах."""
    delays = (3, 8, 20, 45)
    for attempt in range(len(delays) + 1):
        try:
            asyncio.run(synthesize(text, args.voice, args.rate, args.pitch, path))
            if os.path.getsize(path) == 0:
                raise RuntimeError('получен пустой файл')
            return None
        except Exception as exc:
            if attempt == len(delays):
                return str(exc)
            print('  повтор через %d с (попытка %d): %s' % (delays[attempt], attempt + 1, str(exc)[:90]))
            time.sleep(delays[attempt])
    return 'неизвестная ошибка'


def main():
    ap = argparse.ArgumentParser(description='Запись аудиогида нейроголосом')
    ap.add_argument('--voice', default='ru-RU-SvetlanaNeural', help='голос, например ru-RU-SvetlanaNeural или ru-RU-DmitryNeural')
    ap.add_argument('--rate', default='-5%', help='темп, например +0%% или -5%%')
    ap.add_argument('--pitch', default='+0Hz', help='высота голоса')
    ap.add_argument('--force', action='store_true', help='перезаписать существующие файлы')
    ap.add_argument('--pause', type=float, default=2.0, help='пауза между запросами, секунды')
    args = ap.parse_args()

    stops = load_stops()
    os.makedirs(AUDIO_DIR, exist_ok=True)
    done = skipped = 0
    total_bytes = 0
    failed = []
    for stop in stops:
        for i, text in enumerate(stop['text'], start=1):
            path = os.path.join(AUDIO_DIR, '%s-%d.mp3' % (stop['id'], i))
            if os.path.exists(path) and os.path.getsize(path) > 0 and not args.force:
                skipped += 1
                total_bytes += os.path.getsize(path)
                continue
            error = synthesize_with_retry(text, args, path)
            if error:
                failed.append(os.path.basename(path))
                print('ОШИБКА: %s — %s' % (os.path.basename(path), error[:160]), file=sys.stderr)
                continue
            done += 1
            total_bytes += os.path.getsize(path)
            print('%-32s %6d байт  %s' % (os.path.basename(path), os.path.getsize(path), text[:40] + '…'), flush=True)
            time.sleep(args.pause)
    print('\nГолос: %s, темп: %s, дата: %s' % (args.voice, args.rate, date.today().isoformat()))
    print('Записано файлов: %d, уже существовало: %d, объём: %.2f МБ' % (done, skipped, total_bytes / 1048576))
    if failed:
        print('Не записано (%d): %s' % (len(failed), ', '.join(failed)))
        print('Запустите команду ещё раз — существующие файлы будут пропущены.')
        sys.exit(1)


if __name__ == '__main__':
    main()
