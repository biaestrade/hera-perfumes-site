"""Atualiza as fotos da vitrine pelas fotos do Painel da Hera (roda na tarefa diária, junto com precos-do-painel.py).

O documento "site/painel" traz em cada produto do mapa o campo fotoId (o código da foto guardada no artefato do Painel).
O arquivo ferramentas/fotos-painel.json guarda o último fotoId usado em cada produto.

Passo 1 — o que precisa baixar:
    python ferramentas/fotos-do-painel.py painel.json --listar [--forcar ID ID ...]
  Mostra uma linha por foto a baixar: "<id no Painel> <fotoId> <id no site>".
  Precisa baixar quando o fotoId mudou ou quando o produto ainda não tem foto no site.
  Produto que já tem foto e ainda não está no fotos-painel.json só é anotado (a foto atual fica).
  --forcar: baixa de novo esses produtos (id do Painel), mesmo sem mudança.

Passo 2 — baixe cada fotoId do artefato do Painel (ferramenta read_asset) para uma pasta,
  com o nome <fotoId>.jpg / .png / .webp.

Passo 3 — trata e grava:
    python ferramentas/fotos-do-painel.py painel.json --pasta PASTA_DAS_FOTOS [--forcar ID ...]
  Recorta o fundo (rembg somado ao recorte do fundo liso a partir das bordas; sem rembg, só o fundo liso), corta rente ao produto com 4 px
  de margem (igual às fotos atuais), cabe em 800x900 e salva em WebP em assets/produtos/<id do site>.webp.
  Acrescenta no mapa FOTOS do index.html quando faltar. Foto que não baixou ou não recortou bem: fica a antiga
  e entra no resumo, sem travar o resto.
"""
import argparse, json, re, sys
from pathlib import Path

RAIZ = Path(__file__).resolve().parent.parent
REGISTRO = RAIZ / 'ferramentas' / 'fotos-painel.json'
PASTA_FOTOS = RAIZ / 'assets' / 'produtos'
CAIXA = (800, 900)   # a foto cabe nessa caixa
MARGEM = 4           # px em volta do produto, como nas fotos atuais


def ler_json(caminho, padrao):
    try:
        return json.loads(Path(caminho).read_text(encoding='utf-8'))
    except FileNotFoundError:
        return padrao


def produtos_do_site():
    lista = ler_json(RAIZ / 'produtos.json', [])
    por_painel = {}
    for p in lista:
        por_painel[p.get('painel_id') or p['id']] = p['id']  # kits: id no site diferente do id no Painel
    return por_painel


def tem_foto(id_site):
    return (PASTA_FOTOS / f'{id_site}.webp').exists()


def pendentes(mapa, registro, forcar):
    """[(id_painel, fotoId, id_site)] a baixar; e anota no registro quem já tem foto e não estava lá."""
    site = produtos_do_site()
    baixar, anotados, sem_produto = [], [], []
    for id_painel, v in sorted(mapa.items()):
        foto = (v or {}).get('fotoId')
        if not foto:
            continue
        id_site = site.get(id_painel)
        if not id_site:
            sem_produto.append(id_painel)
            continue
        antes = registro.get(id_painel)
        if id_painel in forcar or not tem_foto(id_site) or (antes and antes != foto):
            baixar.append((id_painel, foto, id_site))
        elif not antes:
            registro[id_painel] = foto
            anotados.append(id_painel)
    return baixar, anotados, sem_produto


def tira_fundo(img):
    """Junta dois recortes: o do rembg e o do fundo liso (o que encosta nas bordas com a cor do fundo).
    Fica visível o que qualquer um dos dois manteve: o rembg salva os brilhos claros do frasco num fundo branco,
    e o fundo liso salva caixas claras que o rembg às vezes apaga (ex.: caixa branca num fundo bege)."""
    from PIL import ImageChops
    liso = fundo_liso(img)
    try:
        from rembg import remove, new_session
    except ImportError:
        return liso, 'fundo liso'
    sessao = getattr(tira_fundo, '_sessao', None) or new_session('isnet-general-use')
    tira_fundo._sessao = sessao
    rb = remove(img.convert('RGB'), session=sessao).convert('RGBA')
    alfa = ImageChops.lighter(rb.split()[-1], liso.split()[-1])
    out = img.convert('RGBA'); out.putalpha(alfa)
    return out, 'rembg + fundo liso'


def fundo_liso(img, tol=40):
    """Apaga o fundo de cor lisa que encosta nas bordas (as fotos do Painel têm fundo liso)."""
    from PIL import Image, ImageFilter
    import numpy as np
    rgb = img.convert('RGB'); a = np.asarray(rgb).astype(int); h, w, _ = a.shape
    borda = np.concatenate([a[0], a[-1], a[:, 0], a[:, -1]])
    fundo = np.median(borda, axis=0)
    perto = np.abs(a - fundo).sum(axis=2) <= tol
    try:
        from scipy import ndimage
        rot, _ = ndimage.label(perto)
        tocam = set(np.unique(np.concatenate([rot[0], rot[-1], rot[:, 0], rot[:, -1]]))) - {0}
        fora = np.isin(rot, list(tocam))
    except ImportError:  # sem scipy: preenchimento simples a partir das bordas
        fora = np.zeros_like(perto); pilha = [(0, x) for x in range(w)] + [(h - 1, x) for x in range(w)] + [(y, 0) for y in range(h)] + [(y, w - 1) for y in range(h)]
        while pilha:
            y, x = pilha.pop()
            if 0 <= y < h and 0 <= x < w and perto[y, x] and not fora[y, x]:
                fora[y, x] = True; pilha += [(y + 1, x), (y - 1, x), (y, x + 1), (y, x - 1)]
    alfa = Image.fromarray(np.where(fora, 0, 255).astype('uint8')).filter(ImageFilter.GaussianBlur(0.7))
    out = rgb.convert('RGBA'); out.putalpha(alfa)
    return out


def enquadra(img):
    from PIL import Image
    alfa = img.split()[-1].point(lambda v: 255 if v > 12 else 0)
    caixa = alfa.getbbox()
    if not caixa:
        raise ValueError('o recorte apagou a foto inteira')
    w, h = img.size
    area = (caixa[2] - caixa[0]) * (caixa[3] - caixa[1])
    if area < 0.04 * w * h:
        raise ValueError('o recorte sobrou pequeno demais')
    cheio = sum(img.split()[-1].histogram()[13:]) / (w * h)
    if cheio > 0.97:
        raise ValueError('o fundo não saiu')
    prod = img.crop(caixa)
    esc = min((CAIXA[0] - 2 * MARGEM) / prod.width, (CAIXA[1] - 2 * MARGEM) / prod.height)
    prod = prod.resize((max(1, round(prod.width * esc)), max(1, round(prod.height * esc))), Image.LANCZOS)
    final = Image.new('RGBA', (prod.width + 2 * MARGEM, prod.height + 2 * MARGEM), (0, 0, 0, 0))
    final.paste(prod, (MARGEM, MARGEM), prod)
    return final


def poe_no_index(id_site):
    idx = RAIZ / 'index.html'
    s = idx.read_text(encoding='utf-8')
    m = re.search(r'var FOTOS = (\{.*?\});', s)
    if not m:
        raise ValueError('não achei o mapa FOTOS no index.html')
    fotos = json.loads(m.group(1))
    if id_site in fotos:
        return False
    fotos[id_site] = f'assets/produtos/{id_site}.webp'
    s = s[:m.start(1)] + json.dumps(fotos, ensure_ascii=False) + s[m.end(1):]
    idx.write_text(s, encoding='utf-8', newline='')
    return True


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('painel')
    ap.add_argument('--listar', action='store_true')
    ap.add_argument('--pasta')
    ap.add_argument('--forcar', nargs='*', default=[])
    a = ap.parse_args()
    mapa = (ler_json(a.painel, {}) or {}).get('mapa') or {}
    registro = ler_json(REGISTRO, {})
    baixar, anotados, sem_produto = pendentes(mapa, registro, set(a.forcar))

    def grava_registro():
        REGISTRO.write_text(json.dumps(dict(sorted(registro.items())), ensure_ascii=False, indent=1) + '\n', encoding='utf-8')

    if a.listar or not a.pasta:
        if anotados: grava_registro()
        for b in baixar: print(*b)
        print(f'# {len(baixar)} foto(s) para baixar; {len(anotados)} anotada(s) como atuais', file=sys.stderr)
        return

    from PIL import Image
    pasta = Path(a.pasta)
    feitas, falhas, novas_no_index = [], [], []
    for id_painel, foto, id_site in baixar:
        arq = next((f for f in pasta.glob(f'{foto}.*')), None)
        if not arq:
            falhas.append(f'{id_painel}: foto {foto} não foi baixada (ficou a antiga)'); continue
        try:
            img = Image.open(arq); img.load()
            recortada, como = tira_fundo(img)
            final = enquadra(recortada)
            final.save(PASTA_FOTOS / f'{id_site}.webp', 'WEBP', quality=90, method=6)
            if poe_no_index(id_site): novas_no_index.append(id_site)
            registro[id_painel] = foto
            feitas.append(f'{id_painel} -> assets/produtos/{id_site}.webp {final.size[0]}x{final.size[1]} ({como})')
        except Exception as e:
            falhas.append(f'{id_painel}: não deu para tratar a foto {foto} ({e}); ficou a antiga')
    grava_registro()
    print(f'Fotos: {len(feitas)} trocada(s), {len(falhas)} com problema, {len(anotados)} anotada(s) como atuais')
    for f in feitas: print('  ok', f)
    for f in falhas: print('  !!', f)
    if novas_no_index: print('  novas no mapa FOTOS do index.html:', ', '.join(novas_no_index))
    if sem_produto: print('  no Painel e não no site (ignorados):', ', '.join(sem_produto))


if __name__ == '__main__':
    main()
