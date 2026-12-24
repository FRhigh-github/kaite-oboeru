"""ノートブックを Colab の GPU で実行し、結果を ml/ に持ち帰る（WSL で動かす）。

  wsl -d Ubuntu -- ~/.local/share/uv/tools/google-colab-cli/bin/python ml/colab_run.py 01_train.ipynb [GPU] [追加で送るファイル]

GPU は T4（省略時）、L4、A100。A100,L4 のように並べると、約8分は先頭だけを待ち、だめなら残りも頼む。結果は ml/out/<ノートブック名>/ に入る。

ログインは最初の1回だけ。Windows の DPAPI で暗号化して WSL の ~/.config/colab-cli/token.dpapi に保存し、
この Windows アカウントでしか開けない。やめるときは、このファイルを消して Google アカウントで許可を取り消す。
"""

import os
import subprocess
import sys
import time
from base64 import b64decode, b64encode
from pathlib import Path

import keyring
from colab_cli.cli import main as colab_main
from keyring.backend import KeyringBackend

ML = Path(__file__).resolve().parent
SESSION = "eitango"


TOKEN = Path.home() / ".config/colab-cli/token.dpapi"


def dpapi(action: str, data: bytes) -> bytes:
    """Protect で暗号化、Unprotect で復号。秘密がコマンドの履歴に出ないよう、標準入力で渡す"""
    script = ("$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; "
              "$b=[Convert]::FromBase64String([Console]::In.ReadToEnd()); "
              f"$b=[Security.Cryptography.ProtectedData]::{action}($b,$null,'CurrentUser'); "
              "[Console]::Out.Write([Convert]::ToBase64String($b))")
    return b64decode(subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script],
                                    input=b64encode(data), capture_output=True, check=True, timeout=25).stdout)


class WindowsKeyring(KeyringBackend):
    priority = 1
    token = None  # colab を続けて呼ぶあいだ、毎回復号しない

    def get_password(self, service, username):
        if self.token is None and TOKEN.exists():
            self.token = dpapi("Unprotect", TOKEN.read_bytes()).decode()
        return self.token

    def set_password(self, service, username, password):
        self.token = password
        secret = dpapi("Protect", password.encode())
        TOKEN.parent.mkdir(parents=True, exist_ok=True)
        with open(os.open(TOKEN, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "wb") as f:
            f.write(secret)

    def delete_password(self, service, username):
        self.token = None
        TOKEN.unlink(missing_ok=True)


def colab(*args: str) -> int:
    print("\n>> colab", *args, flush=True)
    sys.argv = ["colab", *args]
    try:
        code = colab_main()
    except SystemExit as e:
        code = e.code
    return code if isinstance(code, int) else int(code is not None)


def main() -> int:
    notebook = ML / sys.argv[1]
    gpus = (sys.argv[2] if len(sys.argv) > 2 else "T4").split(",")
    out = ML / "out" / notebook.stem
    extra = sys.argv[3:]  # colab() が sys.argv を書き換えるので、先に取っておく
    keyring.set_keyring(WindowsKeyring())
    if colab("usage"):
        return 1
    for i in range(40):  # 混んでいると断られるので、30秒おきに頼み直す
        # A100 は数分待つと取れることが多いので、最初の約8分は先頭の GPU だけを頼む
        if any(colab("new", "-s", SESSION, "--gpu", g) == 0 for g in (gpus[:1] if i < 16 else gpus)):
            break
        time.sleep(30)
    else:
        return 1
    try:
        for f in ("data/pairs.jsonl.gz", "data/words.json", "dev_words.txt", "test_words.txt", *extra):
            if colab("upload", "-s", SESSION, str(ML / f), "/content/" + Path(f).name):
                return 1
        # 先生モデルの読み込み中は長く何も出ないので、待ち時間を延ばす
        code = colab("exec", "-s", SESSION, "--timeout", "1800", "-f", str(notebook))
        out.mkdir(parents=True, exist_ok=True)
        for f in ("results.json", "student.pt"):
            code |= colab("download", "-s", SESSION, "/content/" + f, str(out / f))
        return code
    finally:
        # 止め忘れると利用枠が減り続ける
        colab("stop", "-s", SESSION)
        colab("usage")


if __name__ == "__main__":
    sys.exit(main())
