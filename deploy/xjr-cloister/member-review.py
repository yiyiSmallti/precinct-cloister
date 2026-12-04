#!/usr/bin/env python3
"""Read or change the site's Gitea member-review policy using local Access admin credentials."""
import argparse
import json
import sys
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import Request, ProxyHandler, HTTPRedirectHandler, build_opener

ENDPOINT = 'http://127.0.0.1:18086/v1/admin/gitea-member-review'
TOKEN = Path('/srv/cloister/secrets/access-admin-token')


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, message, headers, newurl):
        return None


def main():
    parser = argparse.ArgumentParser(description='管理已映射 Gitea 账号的首次成员审核')
    parser.add_argument('mode', choices=('status', 'on', 'off'), nargs='?', default='status',
                        help='status 查看当前模式，on 开启审核，off 允许已映射账号免审登录')
    args = parser.parse_args()
    headers = {'Accept': 'application/json', 'Authorization': 'Bearer ' + TOKEN.read_text().strip()}
    data = None
    if args.mode != 'status':
        data = json.dumps({'required': args.mode == 'on'}).encode()
        headers['Content-Type'] = 'application/json'
    req = Request(ENDPOINT, headers=headers, data=data, method='GET' if data is None else 'PUT')
    with build_opener(ProxyHandler({}), NoRedirect()).open(req, timeout=10) as resp:
        policy = json.load(resp)
    if type(policy.get('required')) is not bool or (data is not None and policy['required'] != (args.mode == 'on')):
        raise ValueError('服务端未确认审核模式')
    print('Gitea 成员审核：' + ('开启' if policy['required'] else '关闭'))


if __name__ == '__main__':
    try:
        main()
    except HTTPError as error:
        if error.code == 409:
            sys.exit('另一项成员操作正在进行，设置未更改。请稍后重试。')
        sys.exit(f'读取或更新成员审核设置失败（HTTP {error.code}）。')
    except (OSError, URLError, ValueError):
        sys.exit('未能确认审核设置，请在 xjrckj 上以管理员身份重新查询 status。')
