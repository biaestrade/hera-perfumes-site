"""Aplica no produtos.json os preços que o Painel da Hera quer no site.

Uso:  python3 ferramentas/precos-do-painel.py painel.json
painel.json = o documento "site/painel" do banco do Painel: {"mapa": {id: {preco, preco_de, estoque, siteEsgotado}}, "alertas": [{id, nome, motivos}]}
preco = preço de venda (o Pricing do Painel manda sempre).
preco_de = o "De" (valor base do Pricing); vazio ou menor/igual ao preço tira o "De" do perfume.
siteEsgotado (true/false) vira o campo "esgotado" do produtos.json; sem o campo no Painel, fica como está.
Só fica de fora (no preço) o perfume que estiver em "alertas": lá só vão os casos graves.
"""
import json, sys

def main(caminho):
    painel = json.load(open(caminho, encoding='utf-8'))
    mapa = painel.get('mapa') or {}
    bloqueados = {a.get('id') for a in (painel.get('alertas') or [])}
    lista = json.load(open('produtos.json', encoding='utf-8'))
    mudou = []
    for p in lista:
        chave = p.get('painel_id') or p.get('id')  # painel_id: quando o código no Painel é diferente do código no site
        v = mapa.get(chave)
        if not v:
            continue
        # esgotado: vale mesmo para perfume com aviso de preço
        if isinstance(v.get('siteEsgotado'), bool):
            antes_esg = bool(p.get('esgotado'))
            if v['siteEsgotado']: p['esgotado'] = True
            else: p.pop('esgotado', None)
            if antes_esg != bool(p.get('esgotado')):
                mudou.append(f"{p['id']}: esgotado {'sim' if antes_esg else 'não'} → {'sim' if p.get('esgotado') else 'não'}")
        if chave in bloqueados or p['id'] in bloqueados:
            continue
        preco = round(float(v.get('preco') or 0), 2)
        if preco <= 0:
            continue
        de = v.get('preco_de')
        try: de = round(float(de), 2) if de not in (None, '') else None
        except (TypeError, ValueError): de = None
        if de is not None and de <= preco: de = None
        antes = (p.get('preco'), p.get('preco_de'), p.get('estoque'))
        nome = f"{p.get('marca', '')} {p.get('nome', '')} {p.get('vol', '')}".strip()
        p['preco'] = preco
        if de: p['preco_de'] = de
        else: p.pop('preco_de', None)
        est = v.get('estoque')
        if isinstance(est, (int, float)) and est >= 0: p['estoque'] = int(est)
        if antes != (p.get('preco'), p.get('preco_de'), p.get('estoque')):
            r = lambda x: f"R$ {x:.2f}".replace('.', ',') if x else '—'
            partes = []
            if antes[0] != p.get('preco'): partes.append(f"preço {r(antes[0])} → {r(p.get('preco'))}")
            if antes[1] != p.get('preco_de'): partes.append(f"De {r(antes[1])} → {r(p.get('preco_de'))}")
            if antes[2] != p.get('estoque'): partes.append(f"estoque {antes[2]} → {p.get('estoque')}")
            mudou.append(f"{p['id']} ({nome}): " + '; '.join(partes))
    if mudou:
        json.dump(lista, open('produtos.json', 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
        open('produtos.json', 'a', encoding='utf-8').write('\n')
    print(f"{len(mudou)} perfume(s) mudaram; {len(bloqueados)} com aviso ficaram de fora")
    for m in mudou: print(' ', m)

if __name__ == '__main__':
    main(sys.argv[1])
